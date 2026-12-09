import express from 'express';
import multer from 'multer';
import pino from 'pino';
import { createClient } from '@supabase/supabase-js';
import makeWASocket, { useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion } from '@whiskeysockets/baileys';

const { SUPABASE_URL, SUPABASE_SERVICE_KEY, ADMIN_NUMBER, GROUP_LINK, PAIR_KEY, PORT = 3000 } = process.env;
const db = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);
const jid = n => `${n}@s.whatsapp.net`;
const norm = v => { let n = String(v || '').replace(/\D/g, ''); if (n.startsWith('0')) n = '62' + n.slice(1); else if (n.startsWith('8')) n = '62' + n; return n; };

const MSG = {
  accepted: g => `Selamat, kamu diterima di komunitas 79!\nGabung grup di sini: ${g}`,
  reapply: 'Seleksi 79: hasil editan kamu belum cukup. Perbaiki lalu kirim ulang lewat website.',
  declined: 'Seleksi 79: maaf, kamu belum bisa kami terima saat ini.'
};
const CMD = { acc: 'accepted', reap: 'reapply', dec: 'declined' };
let sock, online = false, pairable = false;

async function start() {
  const { state, saveCreds } = await useMultiFileAuthState('auth');
  const { version } = await fetchLatestBaileysVersion();
  sock = makeWASocket({ version, auth: state, logger: pino({ level: 'silent' }), browser: ['79 Seleksi', 'Chrome', '1.0'] });
  sock.ev.on('creds.update', saveCreds);
  sock.ev.on('connection.update', ({ connection, lastDisconnect, qr }) => {
    if (qr) pairable = true;
    if (connection === 'open') { online = true; console.log('WhatsApp terhubung'); }
    if (connection === 'close') {
      online = pairable = false;
      if (lastDisconnect?.error?.output?.statusCode === DisconnectReason.loggedOut) console.log('Logout: hapus folder auth lalu pairing ulang');
      else setTimeout(start, 3000);
    }
  });
  sock.ev.on('messages.upsert', onMessage);
}

// Admin membalas di WhatsApp: "acc 12" / "reap 12" / "dec 12"
async function onMessage({ messages, type }) {
  if (type !== 'notify') return;
  for (const m of messages) {
    try {
      const from = (m.key.remoteJidAlt || m.key.remoteJid || '').split('@')[0];
      const text = (m.message?.conversation || m.message?.extendedTextMessage?.text || '').trim().toLowerCase();
      const hit = /^(acc|reap|dec) (\d+)$/.exec(text);
      if (from !== ADMIN_NUMBER || !hit) continue;
      const status = CMD[hit[1]];
      const { data } = await db.from('applicants').update({ status }).eq('id', hit[2]).eq('status', 'pending').select('whatsapp').maybeSingle();
      if (!data) { await sock.sendMessage(jid(ADMIN_NUMBER), { text: `#${hit[2]} tidak ditemukan atau sudah diproses` }); continue; }
      await sock.sendMessage(jid(data.whatsapp), { text: status === 'accepted' ? MSG.accepted(GROUP_LINK) : MSG[status] });
      await sock.sendMessage(jid(ADMIN_NUMBER), { text: `#${hit[2]} ${status}, notifikasi terkirim` });
    } catch (e) { console.error(e); }
  }
}

const app = express();
app.set('trust proxy', 1);
app.use(express.static('public'));

// Pairing code lewat endpoint, tidak ada di frontend: /api/pair?number=628xxx&key=PAIR_KEY
app.get('/api/pair', async (req, res) => {
  if (!PAIR_KEY || req.query.key !== PAIR_KEY) return res.status(403).json({ error: 'Key salah' });
  if (sock.authState.creds.registered) return res.status(409).json({ error: 'Bot sudah terhubung' });
  if (!pairable) return res.status(503).json({ error: 'Socket belum siap, coba lagi beberapa detik' });
  try { res.json({ code: await sock.requestPairingCode(norm(req.query.number)) }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

const up = multer({ limits: { fileSize: 50 * 1048576, files: 2 } }).fields([{ name: 'video', maxCount: 1 }, { name: 'timeline', maxCount: 1 }]);
const hits = new Map();
app.post('/api/apply', (req, res) => up(req, res, async err => {
  const bad = (m, c = 400) => res.status(c).json({ error: m });
  try {
    if (err) return bad('File terlalu besar atau tidak valid');
    const now = Date.now(), recent = (hits.get(req.ip) || []).filter(t => now - t < 3600e3);
    if (recent.length >= 5) return bad('Terlalu banyak percobaan, coba lagi nanti', 429);
    hits.set(req.ip, [...recent, now]);
    const video = req.files?.video?.[0], photo = req.files?.timeline?.[0];
    const tiktok = String(req.body.tiktok || '').trim().replace(/^@/, '');
    const whatsapp = norm(req.body.whatsapp);
    if (!video?.mimetype.startsWith('video/') || !photo?.mimetype.startsWith('image/') || photo.size > 10 * 1048576)
      return bad('Video dan foto timeline wajib diisi (foto maks 10 MB)');
    if (!/^[\w.]{2,24}$/.test(tiktok) || !/^\d{9,15}$/.test(whatsapp)) return bad('Username TikTok atau nomor WhatsApp tidak valid');
    if (!online) return bad('Server sedang offline, coba beberapa menit lagi', 503);
    const [wa] = await sock.onWhatsApp(whatsapp);
    if (!wa?.exists) return bad('Nomor ini tidak terdaftar di WhatsApp');
    const { data: dup } = await db.from('applicants').select('id').eq('whatsapp', whatsapp).in('status', ['pending', 'accepted']).limit(1);
    if (dup?.length) return bad('Nomor ini sudah terdaftar dan sedang diproses', 409);
    const { data, error } = await db.from('applicants').insert({ tiktok, whatsapp }).select('id').single();
    if (error) throw error;
    const id = data.id;
    try {
      await sock.sendMessage(jid(ADMIN_NUMBER), { video: video.buffer, caption: `Pendaftar #${id}\nTikTok: @${tiktok}\nWhatsApp: ${whatsapp}\n\nBalas salah satu:\nacc ${id}\nreap ${id}\ndec ${id}` });
      await sock.sendMessage(jid(ADMIN_NUMBER), { image: photo.buffer, caption: `Timeline #${id}` });
    } catch (e) { await db.from('applicants').delete().eq('id', id); throw e; }
    res.json({ ok: true });
  } catch (e) { console.error(e); bad('Gagal mengirim, coba lagi', 500); }
}));
app.listen(PORT, () => console.log(`Web jalan di port ${PORT}`));
start();
