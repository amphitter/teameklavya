const mongoose = require('mongoose');
require('dotenv').config();
const User = require('./models/user.model');
const { hashPassword } = require('./utils/password');

(async () => {
  await mongoose.connect(process.env.MONGO_URI);
  const email = 'admin@eklavya.org';
  const exists = await User.findOne({ email });
  if (exists) { console.log('Admin exists'); process.exit(0); }
  const hash = await hashPassword(process.env.ADMIN_PASSWORD || 'Admin@123');
  await User.create({ firstName: 'Super', lastName: 'Admin', email, passwordHash: hash, emailVerified: true, role: 'admin' });
  console.log('Admin created');
  process.exit(0);
})();
