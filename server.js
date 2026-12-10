const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { pipeline } = require('stream/promises');
const { Transform } = require('stream');
const media = require('./lib/media');
const ai = require('./lib/ai');

const env = process.env;
const DATA = path.resolve(env.DATA_DIR || path.join(__dirname, 'data'));
const FILES = path.join(DATA, 'files');
const MAX_BYTES = Number(env.MAX_UPLOAD_MB || 4096) * 1048576;
const MAX_MINUTES = Number(env.MAX_MINUTES || 240);
fs.mkdirSync(FILES, { recursive: true });

/* ---------- banco de dados em arquivo ---------- */
const DB_FILE = path.join(DATA, 'db.json');
const db = fs.existsSync(DB_FILE) ? JSON.parse(fs.readFileSync(DB_FILE, 'utf8')) : { users: {}, projects: {}, sessions: {} };
function save() {
    fs.writeFileSync(DB_FILE + '.tmp', JSON.stringify(db));
    fs.renameSync(DB_FILE + '.tmp', DB_FILE);
}
const dirOf = p => path.join(FILES, p.id);

/* ---------- fila de tarefas (uma por vez; retomada após reiniciar) ---------- */
const queue = [];
let working = false;
function enqueue(job) { queue.push(job); work(); }
async function work() {
    if (working) return;
    working = true;
    while (queue.length) {
        const { projectId, clipId } = queue.shift();
        const project = db.projects[projectId];
        if (!project) continue;
        const target = clipId ? project.clips.find(c => c.id === clipId) : project;
        if (!target) continue;
        try {
            target.status = 'processing'; target.progress = 0; target.error = ''; save();
            if (clipId) await exportClip(project, target); else await analyze(project);
            target.status = 'done'; target.progress = 1;
        } catch (err) {
            console.error(err);
            target.status = 'error'; target.error = err.message.slice(0, 400);
        }
        if (db.projects[projectId]) save(); else fs.rmSync(path.join(FILES, projectId), { recursive: true, force: true });
    }
    working = false;
}

async function analyze(project) {
    const dir = dirOf(project), tmp = path.join(dir, 'tmp');
    const input = path.join(dir, project.source);
    const step = (name, progress) => { project.step = name; project.progress = progress; };
    try {
        if (!project.hasAudio) throw new Error('O vídeo não tem áudio para analisar. O corte manual continua disponível.');
        step('Extraindo o áudio', 0);
        const parts = await media.extractAudio(input, tmp, t => step('Extraindo o áudio', 0.3 * t / project.duration));
        step('Medindo a intensidade', 0.3);
        const levels = await media.loudness(parts);
        let transcript = null;
        const cache = path.join(dir, 'transcript.json');
        if (fs.existsSync(cache)) transcript = JSON.parse(fs.readFileSync(cache, 'utf8'));
        else if (ai.canTranscribe()) {
            step('Transcrevendo', 0.4);
            transcript = await ai.transcribe(parts, p => step('Transcrevendo', 0.4 + 0.4 * p));
            fs.writeFileSync(cache, JSON.stringify(transcript));
        }
        project.hasCaptions = Boolean(transcript && transcript.words.length);
        if (ai.canRank() && transcript && transcript.segments.length) {
            step('A IA está escolhendo os momentos', 0.8);
            project.moments = await ai.rankMoments(transcript.segments, levels, p => step('A IA está escolhendo os momentos', 0.8 + 0.2 * p));
            project.method = 'ia';
        } else {
            project.moments = ai.loudestMoments(levels, project.duration);
            project.method = 'volume';
        }
        step('Concluído', 1);
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
}

async function exportClip(project, clip) {
    const dir = dirOf(project);
    const words = clip.captions ? JSON.parse(fs.readFileSync(path.join(dir, 'transcript.json'), 'utf8')).words : null;
    await media.render({
        input: path.join(dir, project.source), output: path.join(dir, clip.id + '.mp4'),
        start: clip.start, end: clip.end, format: clip.format, fit: clip.fit, words,
        onProgress: p => { clip.progress = p; }
    });
}

/* ---------- utilidades HTTP ---------- */
class Fail extends Error { constructor(status, message) { super(message); this.status = status; } }
const send = (res, status, data, headers = {}) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...headers });
    res.end(JSON.stringify(data));
};
async function body(req) {
    if (!String(req.headers['content-type']).startsWith('application/json')) throw new Fail(415, 'Formato inválido.');
    let text = '';
    for await (const chunk of req) { text += chunk; if (text.length > 10000) throw new Fail(413, 'Pedido muito grande.'); }
    try { return JSON.parse(text) || {}; } catch { throw new Fail(400, 'JSON inválido.'); }
}
const cookie = req => (String(req.headers.cookie).match(/(?:^|; )sid=([a-f0-9]{64})/) || [])[1];
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
function currentUser(req) {
    const s = db.sessions[sha(cookie(req) || '')];
    return s && s.expires > Date.now() ? s.user : null;
}
const sessionCookie = (req, value, age) =>
    `sid=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${age}${req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : ''}`;
function login(req, res, user) {
    const token = crypto.randomBytes(32).toString('hex');
    for (const [k, s] of Object.entries(db.sessions)) if (s.expires < Date.now()) delete db.sessions[k];
    db.sessions[sha(token)] = { user, expires: Date.now() + 7 * 86400000 };
    save();
    send(res, 200, { user }, { 'Set-Cookie': sessionCookie(req, token, 7 * 86400) });
}
const attempts = new Map();
function limit(req) {
    const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress).split(',').pop().trim();
    const now = Date.now(), a = attempts.get(ip);
    if (!a || now > a.reset) attempts.set(ip, { n: 1, reset: now + 600000 });
    else if (++a.n > 30) throw new Fail(429, 'Muitas tentativas. Espere alguns minutos.');
}
const hash = (password, salt) => crypto.scryptSync(password, salt, 64);

function sendFile(req, res, file, type, download) {
    if (!fs.existsSync(file)) throw new Fail(404, 'Arquivo não encontrado.');
    const size = fs.statSync(file).size;
    const headers = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'X-Content-Type-Options': 'nosniff' };
    if (download) headers['Content-Disposition'] = `attachment; filename="${download}"`;
    let start = 0, end = size - 1, status = 200;
    const range = String(req.headers.range).match(/^bytes=(\d*)-(\d*)$/);
    if (range && (range[1] || range[2])) {
        if (range[1]) { start = Number(range[1]); if (range[2]) end = Math.min(end, Number(range[2])); }
        else start = Math.max(0, size - Number(range[2]));
        if (start > end) { res.writeHead(416, { 'Content-Range': `bytes */${size}` }); return res.end(); }
        status = 206;
        headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
    }
    headers['Content-Length'] = end - start + 1;
    res.writeHead(status, headers);
    pipeline(fs.createReadStream(file, { start, end }), res).catch(() => {});
}

// Upload em streaming: o vídeo vai direto para o disco, sem carregar na memória
async function upload(req, res, user, url) {
    if (req.headers['content-type'] !== 'application/octet-stream') throw new Fail(415, 'Formato inválido.');
    if (Number(req.headers['content-length']) > MAX_BYTES) throw new Fail(413, 'Vídeo maior que o limite do servidor.');
    const name = (url.searchParams.get('name') || 'video').slice(0, 150);
    const id = crypto.randomUUID();
    const dir = path.join(FILES, id), temp = path.join(dir, 'upload');
    fs.mkdirSync(dir);
    try {
        let total = 0;
        const guard = new Transform({
            transform(chunk, _, done) {
                total += chunk.length;
                done(total > MAX_BYTES ? new Fail(413, 'Vídeo maior que o limite do servidor.') : null, chunk);
            }
        });
        await pipeline(req, guard, fs.createWriteStream(temp));
        const head = Buffer.alloc(12);
        const fd = fs.openSync(temp); fs.readSync(fd, head, 0, 12, 0); fs.closeSync(fd);
        const mp4 = ['ftyp', 'moov', 'mdat', 'wide'].includes(head.toString('latin1', 4, 8));
        const webm = head.readUInt32BE(0) === 0x1a45dfa3;
        if (!mp4 && !webm) throw new Fail(400, 'Envie um vídeo MP4, MOV, MKV ou WEBM.');
        const source = 'source.' + (mp4 ? 'mp4' : 'webm');
        fs.renameSync(temp, path.join(dir, source));
        const info = await media.probe(path.join(dir, source)).catch(() => ({}));
        if (!info.video || !info.duration) throw new Fail(400, 'Não consegui ler esse vídeo.');
        if (info.duration > MAX_MINUTES * 60) throw new Fail(400, `O limite é de ${MAX_MINUTES} minutos.`);
        db.projects[id] = {
            id, owner: user, name, source, size: total, duration: info.duration, hasAudio: info.audio,
            created: Date.now(), status: 'queued', progress: 0, step: 'Na fila', error: '', method: '', hasCaptions: false, moments: [], clips: []
        };
        save();
        enqueue({ projectId: id });
        send(res, 201, db.projects[id]);
    } catch (err) {
        fs.rmSync(dir, { recursive: true, force: true });
        throw err;
    }
}

async function route(req, res) {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname, m = req.method;
    if (m === 'GET' && (p === '/' || p === '/dashboard')) return sendFile(req, res, path.join(__dirname, 'public/index.html'), 'text/html; charset=utf-8');

    if (m === 'POST' && (p === '/api/register' || p === '/api/login')) {
        limit(req);
        const data = await body(req);
        const name = String(data.username || '').trim().toLowerCase(), password = String(data.password || '');
        if (p === '/api/register') {
            if (env.SIGNUP_CODE && data.code !== env.SIGNUP_CODE) throw new Fail(403, 'Código de convite incorreto.');
            if (!/^[a-z0-9._@-]{3,40}$/.test(name)) throw new Fail(400, 'Usuário: 3 a 40 letras, números, ponto, traço ou @.');
            if (password.length < 6 || password.length > 100) throw new Fail(400, 'A senha precisa ter de 6 a 100 caracteres.');
            if (Object.hasOwn(db.users, name)) throw new Fail(409, 'Esse usuário já existe.');
            const salt = crypto.randomBytes(16).toString('hex');
            db.users[name] = { salt, hash: hash(password, salt).toString('hex') };
        } else {
            const u = Object.hasOwn(db.users, name) && db.users[name];
            if (!u || !crypto.timingSafeEqual(hash(password, u.salt), Buffer.from(u.hash, 'hex'))) throw new Fail(401, 'Usuário ou senha incorretos.');
        }
        return login(req, res, name);
    }

    const user = currentUser(req);
    if (m === 'GET' && p === '/api/me') return send(res, 200, { user, transcription: ai.canTranscribe(), ranking: ai.canRank(), invite: Boolean(env.SIGNUP_CODE) });
    if (!user) throw new Fail(401, 'Faça login novamente.');
    if (m === 'POST' && p === '/api/logout') {
        delete db.sessions[sha(cookie(req))]; save();
        return send(res, 200, {}, { 'Set-Cookie': sessionCookie(req, '', 0) });
    }
    if (m === 'GET' && p === '/api/projects') return send(res, 200, Object.values(db.projects).filter(x => x.owner === user).sort((a, b) => b.created - a.created));
    if (m === 'POST' && p === '/api/upload') return upload(req, res, user, url);

    const match = p.match(/^\/api\/projects\/([a-f0-9-]{36})(?:\/(video|analyze|clips|delete)(?:\/([a-f0-9-]{36}))?)?$/);
    const project = match && Object.hasOwn(db.projects, match[1]) && db.projects[match[1]];
    if (!project || project.owner !== user) throw new Fail(404, 'Não encontrado.');
    const [, , action, clipId] = match;
    const busy = x => x.status === 'queued' || x.status === 'processing';

    if (m === 'GET' && !action) return send(res, 200, project);
    if (m === 'GET' && action === 'video') return sendFile(req, res, path.join(dirOf(project), project.source), project.source.endsWith('mp4') ? 'video/mp4' : 'video/webm');
    if (m === 'GET' && action === 'clips') {
        const clip = project.clips.find(c => c.id === clipId && c.status === 'done');
        if (!clip) throw new Fail(404, 'Clip não encontrado.');
        return sendFile(req, res, path.join(dirOf(project), clip.id + '.mp4'), 'video/mp4', `clip-${clip.id.slice(0, 8)}.mp4`);
    }
    if (m !== 'POST') throw new Fail(404, 'Não encontrado.');
    const data = await body(req);
    if (action === 'analyze') {
        if (busy(project)) throw new Fail(409, 'A análise já está na fila.');
        project.status = 'queued'; save(); enqueue({ projectId: project.id });
        return send(res, 202, project);
    }
    if (action === 'clips') {
        const start = Number(data.start), end = Number(data.end);
        if (!(start >= 0 && end - start >= 1 && end - start <= 600 && end <= project.duration + 0.5)) throw new Fail(400, 'O clip precisa ter de 1 segundo a 10 minutos, dentro do vídeo.');
        if (!Object.hasOwn(media.SIZES, data.format)) throw new Fail(400, 'Formato inválido.');
        if (project.clips.filter(busy).length >= 5) throw new Fail(429, 'Espere as exportações atuais terminarem.');
        const clip = {
            id: crypto.randomUUID(), start, end, format: data.format, fit: data.fit === 'blur' ? 'blur' : 'crop',
            captions: Boolean(data.captions && project.hasCaptions), status: 'queued', progress: 0, error: ''
        };
        project.clips.unshift(clip); save(); enqueue({ projectId: project.id, clipId: clip.id });
        return send(res, 202, clip);
    }
    if (action === 'delete') {
        const running = busy(project) || project.clips.some(busy);
        if (running) throw new Fail(409, 'Espere o processamento terminar para excluir.');
        delete db.projects[project.id]; save();
        fs.rmSync(dirOf(project), { recursive: true, force: true });
        return send(res, 200, {});
    }
    throw new Fail(404, 'Não encontrado.');
}

// Retoma o que estava em andamento antes de reiniciar
for (const project of Object.values(db.projects)) {
    fs.rmSync(path.join(dirOf(project), 'tmp'), { recursive: true, force: true });
    if (project.status === 'queued' || project.status === 'processing') enqueue({ projectId: project.id });
    for (const clip of project.clips) if (clip.status === 'queued' || clip.status === 'processing') enqueue({ projectId: project.id, clipId: clip.id });
}

const server = http.createServer((req, res) => {
    route(req, res).catch(err => {
        if (!err.status) console.error(err);
        if (!res.headersSent) send(res, err.status || 500, { error: err.status ? err.message : 'Erro interno.' }, { Connection: 'close' });
    });
});
server.requestTimeout = 0; // uploads grandes demoram
const PORT = env.PORT || 3000;
server.listen(PORT, '0.0.0.0', () => console.log(`Servidor rodando na porta ${PORT}`));
