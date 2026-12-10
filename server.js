// Lokal: node --env-file=.env server.js (Node 20+). Di Railway cukup isi Variables.
import express from 'express';
import multer from 'multer';
import fs from 'fs';
import crypto from 'crypto';
import pino from 'pino';
import makeWASocket, { useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion } from '@whiskeysockets/baileys';

const { ADMIN_NUMBER, GROUP_LINK, PAIRING_KEY, PORT = 3000, RESET_AUTH } = process.env;
if (!ADMIN_NUMBER || !GROUP_LINK || !PAIRING_KEY) throw new Error('Isi ADMIN_NUMBER, GROUP_LINK, PAIRING_KEY di Variables/.env');

const num = n => n.replace(/\D/g, '').replace(/^0/, '62');
const jid = n => num(n) + '@s.whatsapp.net';
const ADMIN = num(ADMIN_NUMBER);
const withTimeout = (p, ms = 120000) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout kirim ke WhatsApp')), ms))]);

const DATA = process.env.DATA_DIR || '.';
if (RESET_AUTH === 'true') fs.rmSync(DATA + '/auth', { recursive: true, force: true }); // hapus variabel ini setelah sekali jalan
const DB = DATA + '/pending.json'; // shortcut: file JSON, ganti database kalau pendaftar sudah ribuan
const pending = fs.existsSync(DB) ? JSON.parse(fs.readFileSync(DB)) : {};
const save = () => fs.writeFileSync(DB, JSON.stringify(pending));

let sock;
async function start() {
  const { state, saveCreds } = await useMultiFileAuthState(DATA + '/auth');
  const { version } = await fetchLatestBaileysVersion();
  sock = makeWASocket({ version, auth: state, logger: pino({ level: 'silent' }) });
  sock.ev.on('creds.update', saveCreds);
  sock.ev.on('connection.update', ({ connection, lastDisconnect }) => {
    if (connection === 'open') console.log('Bot WhatsApp siap');
    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode;
      console.log('Koneksi WA putus, kode:', code);
      if (code !== DisconnectReason.loggedOut) start();
    }
  });
  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;
    for (const m of messages) {
      // WA versi baru bisa memakai @lid; nomor asli ada di field *Alt
      const ids = [m.key.remoteJid, m.key.remoteJidAlt, m.key.participant, m.key.participantAlt];
      if (!ids.some(j => j && j.split(/[:@]/)[0] === ADMIN)) continue;
      const text = m.message?.conversation || m.message?.extendedTextMessage?.text || '';
      const cmd = text.trim().match(/^(acc|reap|dec)\s+(\w+)/i);
      if (!cmd) continue;
      const [, action, id] = cmd, p = pending[id];
      const reply = t => sock.sendMessage(m.key.remoteJid, { text: t });
      if (!p) { await reply(`ID ${id} tidak ditemukan / sudah diproses.`); continue; }
      const a = action.toLowerCase();
      const msg = {
        acc: `Selamat! Kamu diterima di komunitas 79 (seventynine) 🎉\nGabung grup di sini: ${GROUP_LINK}`,
        reap: 'Halo, hasil seleksi kamu di 79 (seventynine): REAP. Silakan perbaiki editan kamu lalu daftar ulang di website kami.',
        dec: 'Halo, terima kasih sudah mendaftar di 79 (seventynine). Sayangnya kamu belum lolos seleksi kali ini.'
      }[a];
      try {
        await withTimeout(sock.sendMessage(jid(p.wa), { text: msg }));
        delete pending[id]; save();
        await reply(`✅ ${a.toUpperCase()} terkirim ke @${p.tiktok} (${p.wa})`);
      } catch (e) { console.error('Gagal kirim ke pendaftar:', e); await reply(`❌ Gagal kirim ke ${p.wa}: ${e.message}`); }
    }
  });
}

const upload = multer({ dest: 'tmp/', limits: { fileSize: 50 * 1024 * 1024 } });
const app = express();
app.use(express.static('public'));

// Pairing code: buka /pairing?phone=628xxx&key=PAIRING_KEY (tidak ada di frontend)
app.get('/pairing', async (req, res) => {
  if (req.query.key !== PAIRING_KEY) return res.sendStatus(404);
  if (sock.authState.creds.registered) return res.send('Bot sudah terhubung.');
  try { res.send(await sock.requestPairingCode(String(req.query.phone).replace(/\D/g, ''))); }
  catch (e) { res.status(500).send(e.message); }
});

app.post('/api/apply', upload.fields([{ name: 'video', maxCount: 1 }, { name: 'timeline', maxCount: 1 }]), async (req, res) => {
  const { video: [v] = [], timeline: [t] = [] } = req.files || {};
  const tiktok = String(req.body.tiktok || '').replace(/^@/, '').trim();
  const wa = String(req.body.wa || '').replace(/\D/g, '');
  const clean = () => [v, t].forEach(f => f && fs.unlink(f.path, () => {}));
  try {
    if (!v?.mimetype.startsWith('video/') || !t?.mimetype.startsWith('image/') || !/^[\w.]{2,30}$/.test(tiktok) || !/^(62|0)8\d{7,12}$/.test(wa))
      return res.status(400).json({ error: 'Data belum lengkap atau formatnya salah.' });
    if (!sock?.user) return res.status(503).json({ error: 'Bot WhatsApp belum tersambung, coba lagi sebentar.' });
    const id = crypto.randomBytes(3).toString('hex');
    console.log(`[${id}] form masuk, video ${Math.round(v.size / 1024)} KB`);
    const [r] = await withTimeout(sock.onWhatsApp(jid(ADMIN_NUMBER)), 30000);
    if (!r?.exists) { console.error('ADMIN_NUMBER tidak terdaftar di WhatsApp:', ADMIN_NUMBER); return res.status(500).json({ error: 'Nomor admin tidak terdaftar di WhatsApp.' }); }
    console.log(`[${id}] kirim video ke admin`);
    await withTimeout(sock.sendMessage(r.jid, { video: fs.readFileSync(v.path), caption: `📥 Pendaftar baru\nID: ${id}\nTikTok: @${tiktok}\nWA: ${wa}\n\nBalas:\nACC ${id}\nREAP ${id}\nDEC ${id}` }));
    console.log(`[${id}] kirim timeline ke admin`);
    await withTimeout(sock.sendMessage(r.jid, { image: fs.readFileSync(t.path), caption: `Timeline @${tiktok} (ID ${id})` }));
    pending[id] = { wa, tiktok }; save();
    console.log(`[${id}] selesai`);
    res.json({ ok: true });
  } catch (e) { console.error('Gagal apply:', e); res.status(500).json({ error: 'Gagal mengirim, coba lagi sebentar.' }); }
  finally { clean(); }
});

start().then(() => app.listen(PORT, () => console.log('Web di port ' + PORT)));
