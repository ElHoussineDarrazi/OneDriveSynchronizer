const express = require('express');
const cors = require('cors');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());

// Route de base : info sur le backend
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', service: 'OneDriveSynchronizer-backend' });
});

app.listen(PORT, () => {
  console.log(`Backend Express démarré sur http://localhost:${PORT}`);
});
