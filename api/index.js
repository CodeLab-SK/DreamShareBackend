const { createApp } = require('../server');

module.exports = async (req, res) => {
  try {
    const app = await createApp();
    return app(req, res);
  } catch (error) {
    console.error('DreamShare startup failed:', error);
    return res.status(503).json({ error: 'Storage is unavailable. Check the backend MongoDB configuration.' });
  }
};
