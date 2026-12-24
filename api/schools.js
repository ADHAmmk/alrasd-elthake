const { INDEX_KEY, command, pipeline, schoolKey } = require('../lib/redis-store');
const VALID_LEVELS = new Set(['إعدادي', 'ثانوي', 'ابتدائي']);

module.exports = async function handler(req, res) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  const level = req.query?.level == null ? null : String(req.query.level);
  if (level !== null && !VALID_LEVELS.has(level)) {
    return res.status(400).json({ error: 'المرحلة التعليمية غير صحيحة.' });
  }
  try {
    const ids = await command(['SMEMBERS', INDEX_KEY]);
    if (!Array.isArray(ids)) throw new Error('Invalid school index');
    if (!ids.length) return res.status(200).json([]);
    const records = await pipeline(ids.map(id => ['GET', schoolKey(id)]));
    const schools = records.map((record, index) => {
      if (!record) return null;
      const data = JSON.parse(record);
      return { id: ids[index], ...(data.school || {}) };
    }).filter(Boolean);
    return res.status(200).json(level ? schools.filter(school => school.level === level) : schools);
  } catch (error) {
    console.error('Unable to load schools:', error.message);
    return res.status(error.code === 'UPSTASH_CONFIG' ? 503 : 500)
      .json({ error: 'School service unavailable' });
  }
};
