// Operações de vídeo com FFmpeg
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

function run(cmd, args, { cwd, onTime } = {}) {
    return new Promise((resolve, reject) => {
        const p = spawn(cmd, args, { cwd });
        let out = '', err = '';
        p.stdout.on('data', d => {
            const text = String(d);
            const m = onTime && text.match(/out_time_us=(\d+)/);
            if (m) onTime(m[1] / 1e6); else out += text;
        });
        p.stderr.on('data', d => { err = (err + d).slice(-200000); });
        p.on('error', reject);
        p.on('close', code => code === 0 ? resolve({ out, err }) : reject(new Error(`${cmd} falhou: ${err.slice(-400)}`)));
    });
}
// Só arquivos locais: um upload malicioso não consegue fazer o FFmpeg acessar a rede
const SAFE = ['-protocol_whitelist', 'file,pipe'];
const ffmpeg = (args, opts) => run('ffmpeg', ['-hide_banner', '-nostdin', '-y', ...args], opts);

async function probe(file) {
    const { out } = await run('ffprobe', ['-v', 'error', ...SAFE, '-show_entries', 'format=duration:stream=codec_type', '-of', 'json', file]);
    const info = JSON.parse(out);
    const has = type => (info.streams || []).some(s => s.codec_type === type);
    return { duration: Number(info.format && info.format.duration) || 0, video: has('video'), audio: has('audio') };
}

// Extrai o áudio em partes pequenas (para a transcrição) e mede o volume por segundo
async function extractAudio(input, dir, onTime) {
    fs.mkdirSync(dir, { recursive: true });
    await ffmpeg(['-progress', 'pipe:1', ...SAFE, '-i', input, '-vn', '-ac', '1', '-ar', '16000', '-b:a', '48k',
        '-f', 'segment', '-segment_time', '600', path.join(dir, 'part%04d.mp3')], { onTime });
    return fs.readdirSync(dir).filter(f => f.endsWith('.mp3')).sort().map(f => path.join(dir, f));
}

async function loudness(parts) {
    const levels = [];
    for (const [i, part] of parts.entries()) {
        const { out } = await ffmpeg(['-i', part, '-af',
            'asetnsamples=16000,astats=metadata=1:reset=1,ametadata=print:key=lavfi.astats.Overall.RMS_level:file=-', '-f', 'null', '-']);
        let second = i * 600;
        for (const m of out.matchAll(/RMS_level=(-?[\d.]+|-inf)/g)) {
            levels[second++] = m[1] === '-inf' ? 0 : Math.pow(10, Number(m[1]) / 20);
        }
    }
    return Array.from(levels, v => v || 0);
}

const SIZES = { '9:16': [1080, 1920], '1:1': [1080, 1080], '16:9': [1920, 1080] };

const assTime = s => {
    const c = Math.max(0, Math.round(s * 100));
    return `${Math.floor(c / 360000)}:${String(Math.floor(c / 6000) % 60).padStart(2, '0')}:${String(Math.floor(c / 100) % 60).padStart(2, '0')}.${String(c % 100).padStart(2, '0')}`;
};
const assText = t => t.replace(/[{}\\\r\n]/g, ' ').trim();

// Legendas sincronizadas, com a palavra falada destacada em amarelo
function buildSubtitles(words, start, end, [W, H]) {
    const inside = words.filter(w => w.end > start && w.start < end);
    const groups = [];
    for (const w of inside) {
        const g = groups.at(-1);
        if (!g || g.length >= 4 || w.start - g.at(-1).end > 0.8) groups.push([w]); else g.push(w);
    }
    const events = [];
    for (const g of groups) {
        g.forEach((w, i) => {
            const from = w.start - start;
            const to = (g[i + 1] ? g[i + 1].start : w.end) - start;
            const line = g.map((x, j) => j === i ? `{\\c&H00E5FF&}${assText(x.word)}{\\c&HFFFFFF&}` : assText(x.word)).join(' ');
            if (to > from) events.push(`Dialogue: 0,${assTime(from)},${assTime(to)},Base,,0,0,0,,${line}`);
        });
    }
    return `[Script Info]
ScriptType: v4.00+
PlayResX: ${W}
PlayResY: ${H}

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, OutlineColour, BackColour, Bold, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV
Style: Base,DejaVu Sans,${Math.round(W / 15)},&H00FFFFFF,&H00000000,&H00000000,1,1,5,0,2,60,60,${Math.round(H * 0.17)}

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
${events.join('\n')}
`;
}

// Gera o clip final. Sem logotipo e sem marca-d'água.
async function render({ input, output, start, end, format, fit, words, onProgress }) {
    const [W, H] = SIZES[format];
    const dir = path.dirname(output);
    let filter = fit === 'blur'
        ? `split[a][b];[a]scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},gblur=sigma=30[bg];[b]scale=${W}:${H}:force_original_aspect_ratio=decrease:force_divisible_by=2[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2`
        : `scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H}`;
    const subs = path.basename(output) + '.ass';
    if (words) {
        fs.writeFileSync(path.join(dir, subs), buildSubtitles(words, start, end, [W, H]));
        filter += `,ass=${subs}`;
    }
    try {
        await ffmpeg(['-progress', 'pipe:1', ...SAFE, '-ss', String(start), '-i', input, '-t', String(end - start),
            '-filter_complex', filter + ',setsar=1', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p',
            '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart', output],
            { cwd: dir, onTime: t => onProgress(Math.min(0.99, t / (end - start))) });
    } finally {
        fs.rmSync(path.join(dir, subs), { force: true });
    }
}

module.exports = { probe, extractAudio, loudness, render, SIZES };
