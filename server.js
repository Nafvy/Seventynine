// Jalankan: cp .env.example .env, isi, lalu: node --env-file=.env server.js (Node 20+)
const express = require('express'), multer = require('multer'), fs = require('fs'), crypto = require('crypto');
const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion } = require('@whiskeysockets/baileys');
const pino = require('pino');
const { ADMIN_NUMBER, GROUP_LINK, PAIRING_KEY, PORT = 3000 } = process.env;
if (!ADMIN_NUMBER || !GROUP_LINK || !PAIRING_KEY) throw new Error('Isi ADMIN_NUMBER, GROUP_LINK, PAIRING_KEY di .env');

const DATA = process.env.DATA_DIR || '.';
const DB = DATA + '/pending.json'; // shortcut: file JSON, ganti database kalau pendaftar sudah ribuan
const pending = fs.existsSync(DB) ? JSON.parse(fs.readFileSync(DB)) : {};
const save = () => fs.writeFileSync(DB, JSON.stringify(pending));
const jid = n => n.replace(/\D/g, '').replace(/^0/, '62') + '@s.whatsapp.net';

let sock;
async function start() {
  const { state, saveCreds } = await useMultiFileAuthState(DATA + '/auth');
  const { version } = await fetchLatestBaileysVersion();
  sock = makeWASocket({ version, auth: state, logger: pino({ level: 'silent' }) });
  sock.ev.on('creds.update', saveCreds);
  sock.ev.on('connection.update', ({ connection, lastDisconnect }) => {
    if (connection === 'open') console.log('Bot WhatsApp siap');
    if (connection === 'close' && lastDisconnect?.error?.output?.statusCode !== DisconnectReason.loggedOut) start();
  });
  sock.ev.on('messages.upsert', async ({ messages }) => {
    for (const m of messages) {
      const from = (m.key.participant || m.key.remoteJid || '').replace(/\D.*/, '');
      const text = m.message?.conversation || m.message?.extendedTextMessage?.text || '';
      const cmd = text.trim().match(/^(acc|reap|dec)\s+(\w+)/i);
      if (!cmd || !(from.startsWith(ADMIN_NUMBER) || m.key.fromMe && m.key.remoteJid.startsWith(ADMIN_NUMBER))) continue;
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
        await sock.sendMessage(jid(p.wa), { text: msg });
        delete pending[id]; save();
        await reply(`✅ ${a.toUpperCase()} terkirim ke @${p.tiktok} (${p.wa})`);
      } catch (e) { await reply(`❌ Gagal kirim ke ${p.wa}: ${e.message}`); }
    }
  });
}

const upload = multer({ dest: 'tmp/', limits: { fileSize: 50 * 1024 * 1024 } });
const app = express();
app.use(express.static('public'));

// Pairing code: buka seventynine.my.id/pairing?phone=628xxx&key=PAIRING_KEY (tidak ada di frontend)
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
    const id = crypto.randomBytes(3).toString('hex'), [r] = await sock.onWhatsApp(jid(ADMIN_NUMBER));
    if (!r?.exists) { console.error('ADMIN_NUMBER tidak terdaftar di WhatsApp:', ADMIN_NUMBER); return res.status(500).json({ error: 'Nomor admin tidak terdaftar di WhatsApp.' }); }
    const admin = r.jid;
    await sock.sendMessage(admin, { video: fs.readFileSync(v.path), caption: `📥 Pendaftar baru\nID: ${id}\nTikTok: @${tiktok}\nWA: ${wa}\n\nBalas:\nACC ${id}\nREAP ${id}\nDEC ${id}` });
    await sock.sendMessage(admin, { image: fs.readFileSync(t.path), caption: `Timeline @${tiktok} (ID ${id})` });
    pending[id] = { wa, tiktok }; save();
    res.json({ ok: true });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Gagal mengirim, coba lagi sebentar.' }); }
  finally { clean(); }
});

start().then(() => app.listen(PORT, () => console.log('Web di port ' + PORT)));
