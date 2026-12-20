require('./config/backendEnv').loadBackendEnv();
const mongoose = require('mongoose');

const uri = process.env.MONGO_URI;
console.log('MONGO_URI loaded?', !!uri);
if (uri) console.log('Starts with:', uri.split('@')[0].split(':')[0] + '://...@' + (uri.split('@')[1] || '(no @ found)'));

mongoose
  .connect(uri, { serverSelectionTimeoutMS: 8000 })
  .then((c) => { console.log('CONNECTED to', c.connection.host); process.exit(0); })
  .catch((e) => { console.error('REAL ERROR:', e.name, '-', e.message); process.exit(1); });