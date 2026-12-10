const express = require('express');
const cors = require('cors');
const authRouter = require('./auth');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());

// Route de base : info sur le backend
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', service: 'OneDriveSynchronizer-backend' });
});

// Authentification Microsoft + acces OneDrive (Microsoft Graph)
app.use('/api/auth', authRouter);
app.use('/api', authRouter);

app.listen(PORT, () => {
  console.log(`Backend Express démarré sur http://localhost:${PORT}`);
  console.log(`[auth] Microsoft configure : ${authRouter.isConfigured() ? 'OUI' : 'NON (definir MICROSOFT_CLIENT_ID / MICROSOFT_CLIENT_SECRET / REDIRECT_URI)'}`);
});
