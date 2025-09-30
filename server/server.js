// Simple Express backend for the School App
require('dotenv').config();
const express = require('express');
const cors = require('cors');
const bodyParser = require('body-parser');
const fs = require('fs');
const path = require('path');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const multer = require('multer');
const nodeCron = require('node-cron');
const nodemailer = require('nodemailer');

const app = express();
app.use(cors());
app.use(bodyParser.json());

// Serve static files from public folder
app.use(express.static(path.join(__dirname, '..', 'public')));

// Serve uploaded files
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

const DB_PATH = path.join(__dirname, 'db.json');
function readDb() {
  return JSON.parse(fs.readFileSync(DB_PATH));
}
function writeDb(obj) {
  fs.writeFileSync(DB_PATH, JSON.stringify(obj, null, 2));
}

const JWT_SECRET = process.env.JWT_SECRET || 'change_this_secret';
const PORT = process.env.PORT || 3000;

// Ensure uploads folder exists
if(!fs.existsSync(path.join(__dirname, 'uploads'))){ fs.mkdirSync(path.join(__dirname, 'uploads')) }

// simple seeder for admin if placeholder present
(function seedAdmin(){
  const db = readDb();
  const u = db.users && db.users[0];
  if(u && u.passwordHash && u.passwordHash.startsWith('<REPLACE')){
    const hash = bcrypt.hashSync('Password123!', 10);
    u.passwordHash = hash;
    writeDb(db);
    console.log('Seeded default admin with password Password123! — please change it');
  }
})();

// Multer for uploads
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, path.join(__dirname, 'uploads')),
  filename: (req, file, cb) => {
    const name = Date.now() + '_' + file.originalname.replace(/\s+/g,'_');
    cb(null, name);
  }
});
const upload = multer({ storage });

function authMiddleware(req, res, next){
  const header = req.headers.authorization;
  if(!header) return res.status(401).json({ error: 'No token' });
  const token = header.split(' ')[1];
  try{
    const payload = jwt.verify(token, JWT_SECRET);
    req.user = payload;
    next();
  }catch(e){ res.status(401).json({ error: 'Invalid token' }); }
}

// Auth routes
app.post('/api/login', (req, res) => {
  const { email, password } = req.body;
  const db = readDb();
  const user = db.users.find(u => u.email === email);
  if(!user) return res.status(401).json({ error: 'Invalid credentials' });
  if(!bcrypt.compareSync(password, user.passwordHash)) return res.status(401).json({ error: 'Invalid credentials' });
  const token = jwt.sign({ id: user.id, email: user.email, role: user.role }, JWT_SECRET, { expiresIn: '12h' });
  res.json({ token });
});

// Events
app.get('/api/events', (req, res) => { const db = readDb(); res.json(db.events || []); });
app.post('/api/events', authMiddleware, (req, res) => {
  const db = readDb();
  const ev = req.body;
  ev.id = Date.now();
  db.events.push(ev);
  writeDb(db);
  res.json(ev);
});
app.put('/api/events/:id', authMiddleware, (req, res) => {
  const id = Number(req.params.id);
  const db = readDb();
  const idx = db.events.findIndex(e => e.id === id);
  if(idx===-1) return res.status(404).json({ error: 'Not found' });
  db.events[idx] = Object.assign(db.events[idx], req.body);
  writeDb(db);
  res.json(db.events[idx]);
});
app.delete('/api/events/:id', authMiddleware, (req, res) => {
  const id = Number(req.params.id);
  const db = readDb();
  db.events = db.events.filter(e => e.id !== id);
  writeDb(db);
  res.json({ ok: true });
});

// Gallery upload
app.post('/api/gallery', authMiddleware, upload.single('media'), (req,res) => {
  const db = readDb();
  const item = {
    id: Date.now(),
    title: req.body.title || '',
    caption: req.body.caption || '',
    file: req.file ? `/uploads/${req.file.filename}` : null,
    createdAt: new Date().toISOString()
  };
  db.gallery.push(item);
  writeDb(db);
  res.json(item);
});
app.get('/api/gallery', (req,res) => { const db = readDb(); res.json(db.gallery || []); });

// Announcements
app.get('/api/announcements', (req,res) => { const db = readDb(); res.json(db.announcements || []); });
app.post('/api/announcements', authMiddleware, (req,res) => {
  const db = readDb();
  const a = { id: Date.now(), text: req.body.text, createdAt: new Date().toISOString() };
  db.announcements.push(a); writeDb(db); res.json(a);
});

// Partners
app.get('/api/partners', (req,res) => { const db = readDb(); res.json(db.partners || []); });
app.post('/api/partners', authMiddleware, (req,res) => { const db = readDb(); const p = { id: Date.now(), name:req.body.name, link:req.body.link, note:req.body.note||'' }; db.partners.push(p); writeDb(db); res.json(p); });

// Simple endpoint to seed an admin (protected in production)
app.post('/api/seed-admin', (req,res)=>{
  const db = readDb();
  if(db.users && db.users.length>0) return res.json({ ok:false, msg:'users exist' });
  const hash = bcrypt.hashSync('Password123!', 10);
  db.users = [{ id:1, email:'admin@example.com', passwordHash:hash, role:'admin' }];
  writeDb(db);
  res.json({ ok:true });
});

// Reminder email job: sends emails for events happening within reminder window
const REMINDER_EMAILS = process.env.REMINDER_EMAILS === 'true';
let transporter = null;
if(REMINDER_EMAILS){
  transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT || 587),
    secure: false,
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
  });
}

// Cron every 10 minutes to check for upcoming events with reminders
nodeCron.schedule('*/10 * * * *', () => {
  try{
    const db = readDb();
    const now = Date.now();
    const soonWindow = 1000*60*60*24; // 24h window (customise)
    db.events.forEach(ev=>{
      if(!ev.reminderMinutes) return; // only events with reminders
      const evTime = new Date(ev.datetime).getTime();
      const diff = evTime - now;
      const minutesLeft = Math.round(diff/60000);
      if(minutesLeft >0 && minutesLeft <= Number(ev.reminderMinutes)){
        // send email reminders if enabled and ev.recipients is an array of emails
        if(REMINDER_EMAILS && transporter && ev.recipients && ev.recipients.length){
          ev.recipients.forEach(email=>{
            transporter.sendMail({ from: process.env.FROM_EMAIL, to: email, subject: `Reminder: ${ev.title}`, text: `Event ${ev.title} starts on ${ev.datetime}.` }, (err,info)=>{});
          });
        }
        // You might also mark as reminded to avoid duplicate sends. Simple approach: set ev._reminded=true
        if(!ev._reminded){ ev._reminded = true; writeDb(db); }
      }
    });
  }catch(e){ console.error(e); }
});

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'index.html'));
});

app.listen(PORT, ()=> console.log('Server running on', PORT));
