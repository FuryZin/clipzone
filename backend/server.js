const express = require('express');
const session = require('express-session');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const app = express();

// No Railway, crie um Volume e defina DATA_DIR com o caminho dele (ex: /data)
// para as contas não sumirem a cada novo deploy.
const DATA_DIR = process.env.DATA_DIR || __dirname;
const USERS_FILE = path.join(DATA_DIR, 'users.json');

function loadUsers() {
    try {
        return JSON.parse(fs.readFileSync(USERS_FILE, 'utf8'));
    } catch (err) {
        if (err.code === 'ENOENT') return {};
        throw err;
    }
}
const users = Object.assign(Object.create(null), loadUsers());
const saveUsers = () => fs.writeFileSync(USERS_FILE, JSON.stringify(users));

const hash = (password, salt) => crypto.scryptSync(password, salt, 64);

function passwordMatches(user, password) {
    return crypto.timingSafeEqual(hash(password, user.salt), Buffer.from(user.hash, 'hex'));
}
function createPassword(password) {
    const salt = crypto.randomBytes(16).toString('hex');
    return { salt, hash: hash(password, salt).toString('hex') };
}

app.set('trust proxy', 1); // necessário atrás do proxy do Railway
app.use(express.json({ limit: '10kb' }));
app.use(session({
    secret: process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex'),
    resave: false,
    saveUninitialized: false,
    cookie: { httpOnly: true, sameSite: 'lax', secure: 'auto', maxAge: 7 * 24 * 60 * 60 * 1000 }
}));

// Limite simples contra tentativas de adivinhar senha
const attempts = new Map();
function limit(req, res, next) {
    const now = Date.now();
    const item = attempts.get(req.ip);
    if (!item || now > item.reset) attempts.set(req.ip, { count: 1, reset: now + 10 * 60 * 1000 });
    else if (++item.count > 30) return res.status(429).json({ error: 'Muitas tentativas. Espere alguns minutos.' });
    next();
}

function readCredentials(req) {
    const { username, password } = req.body || {};
    return {
        username: typeof username === 'string' ? username.trim().toLowerCase() : '',
        password: typeof password === 'string' ? password : ''
    };
}

function startSession(req, res, username) {
    req.session.regenerate(err => {
        if (err) return res.status(500).json({ error: 'Erro ao iniciar a sessão.' });
        req.session.user = username;
        res.json({ user: username });
    });
}

app.post('/api/register', limit, (req, res) => {
    const { username, password } = readCredentials(req);
    if (!/^[a-z0-9._@-]{3,40}$/.test(username)) {
        return res.status(400).json({ error: 'Usuário: 3 a 40 letras, números, ponto, traço ou @.' });
    }
    if (password.length < 6 || password.length > 100) {
        return res.status(400).json({ error: 'A senha precisa ter de 6 a 100 caracteres.' });
    }
    if (users[username]) return res.status(409).json({ error: 'Esse usuário já existe.' });
    users[username] = createPassword(password);
    saveUsers();
    startSession(req, res, username);
});

app.post('/api/login', limit, (req, res) => {
    const { username, password } = readCredentials(req);
    const user = users[username];
    if (!user || !passwordMatches(user, password)) {
        return res.status(401).json({ error: 'Usuário ou senha incorretos.' });
    }
    startSession(req, res, username);
});

app.get('/api/me', (req, res) => res.json({ user: req.session.user || null }));

app.post('/api/logout', (req, res) => req.session.destroy(() => res.json({ ok: true })));

app.post('/api/password', limit, (req, res) => {
    const user = users[req.session.user];
    if (!user) return res.status(401).json({ error: 'Faça login novamente.' });
    const { current, next } = req.body || {};
    if (typeof current !== 'string' || !passwordMatches(user, current)) {
        return res.status(400).json({ error: 'Senha atual incorreta.' });
    }
    if (typeof next !== 'string' || next.length < 6 || next.length > 100) {
        return res.status(400).json({ error: 'A nova senha precisa ter de 6 a 100 caracteres.' });
    }
    users[req.session.user] = createPassword(next);
    saveUsers();
    res.json({ ok: true });
});

// Só o index.html é público (server.js e users.json ficam protegidos)
app.get(['/', '/dashboard'], (req, res) => res.sendFile(path.join(__dirname, 'index.html')));

// O Railway exige que você use a porta que ele te der
const PORT = process.env.PORT || 3000;
app.listen(PORT, '0.0.0.0', () => console.log(`Servidor rodando na porta ${PORT}`));
