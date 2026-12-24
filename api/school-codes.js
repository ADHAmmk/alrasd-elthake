const {
  createRedisStore,
  authorizeAdmin,
  listAdminData,
  reviewRequest,
  registerSchool,
  activateSchoolCode,
  updateRegisteredSchool,
  deleteRegisteredSchool,
  setSchoolCodeSuspended
} = require('../lib/school-code-service');
const { INDEX_KEY, command, pipeline, schoolKey } = require('../lib/redis-store');

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    let body = req.body;
    if (typeof body === 'string') {
      try { body = JSON.parse(body); }
      catch (error) { return res.status(400).json({ error: 'Invalid JSON' }); }
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return res.status(400).json({ error: 'بيانات الطلب غير صحيحة.' });
    }

    const store = createRedisStore();
    const forwarded = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown')
      .split(',')[0].trim();
    await authorizeAdmin(store, body.password, forwarded, process.env.SCHOOL_CODES_PASSWORD);
    const requestedLevel = body.level == null ? null : String(body.level);
    if (requestedLevel !== null && !['إعدادي','ثانوي','ابتدائي'].includes(requestedLevel)) return res.status(400).json({ error: 'المرحلة التعليمية غير صحيحة.' });

    if (body.action === 'list') {
      // Synchronize schools already present in the shared school directory with the code ledger.
      const ids = await command(['SMEMBERS', INDEX_KEY]);
      if (Array.isArray(ids) && ids.length) {
        const rows = await pipeline(ids.map(id => ['GET', schoolKey(id)]));
        for (const raw of rows) {
          if (!raw) continue;
          try {
            const saved = typeof raw === 'string' ? JSON.parse(raw) : raw;
            const school = saved?.school || saved;
            if (school && school.dir && school.adm && school.sch && school.level && school.head) {
              await registerSchool(store, { school });
            }
          } catch (error) {
            // Skip malformed legacy directory entries; valid schools are still listed.
            console.warn('Skipping an invalid school directory entry:', error.message);
          }
        }
      }
      return res.status(200).json(await listAdminData(store, requestedLevel));
    }

    if (body.action === 'activate-school') {
      if (requestedLevel && !(await listAdminData(store, requestedLevel)).codes.some(item => item.schoolId === body.schoolId)) return res.status(404).json({ error: 'المدرسة غير موجودة في هذه المرحلة.' });
      if (typeof body.schoolId !== 'string' || !body.schoolId) {
        return res.status(400).json({ error: 'المدرسة غير محددة.' });
      }
      const result = await activateSchoolCode(store, body.schoolId);
      return res.status(200).json({ status: 'approved', code: result.code });
    }

    if (body.action === 'deactivate-school' || body.action === 'reactivate-school') {
      if (requestedLevel && !(await listAdminData(store, requestedLevel)).codes.some(item => item.schoolId === body.schoolId)) return res.status(404).json({ error: 'المدرسة غير موجودة في هذه المرحلة.' });
      if (typeof body.schoolId !== 'string' || !body.schoolId) return res.status(400).json({ error: 'المدرسة غير محددة.' });
      const suspended = body.action === 'deactivate-school';
      const result = await setSchoolCodeSuspended(store, body.schoolId, suspended);
      return res.status(200).json(result);
    }

    if (body.action === 'update-school') {
      if (requestedLevel && !(await listAdminData(store, requestedLevel)).codes.some(item => item.schoolId === body.schoolId)) return res.status(404).json({ error: 'المدرسة غير موجودة في هذه المرحلة.' });
      if (typeof body.schoolId !== 'string' || !body.schoolId || !body.school) return res.status(400).json({ error: 'بيانات المدرسة غير مكتملة.' });
      const result = await updateRegisteredSchool(store, body.schoolId, { school: body.school });
      return res.status(200).json(result);
    }

    if (body.action === 'delete-school') {
      if (requestedLevel && !(await listAdminData(store, requestedLevel)).codes.some(item => item.schoolId === body.schoolId)) return res.status(404).json({ error: 'المدرسة غير موجودة في هذه المرحلة.' });
      if (typeof body.schoolId !== 'string' || !body.schoolId) return res.status(400).json({ error: 'المدرسة غير محددة.' });
      const result = await deleteRegisteredSchool(store, body.schoolId);
      return res.status(200).json(result);
    }

    if (body.action === 'approve' || body.action === 'reject') {
      if (requestedLevel && !(await listAdminData(store, requestedLevel)).pending.some(item => item.id === body.requestId)) return res.status(404).json({ error: 'طلب التحويل غير موجود في هذه المرحلة.' });
      if (typeof body.requestId !== 'string' || !/^[a-f0-9]{32}$/.test(body.requestId)) {
        return res.status(400).json({ error: 'طلب غير صالح.' });
      }
      const request = await reviewRequest(store, body.requestId, body.action);
      return res.status(200).json({ status: request.status, code: request.code || null });
    }

    return res.status(400).json({ error: 'الإجراء غير صالح.' });
  } catch (error) {
    if (error.status) return res.status(error.status).json({ error: error.message });
    console.error('Unable to access school codes:', error);
    return res.status(error.code === 'UPSTASH_CONFIG' ? 503 : 500)
      .json({ error: error.code === 'UPSTASH_CONFIG'
        ? 'إعدادات قاعدة البيانات غير مكتملة على Vercel. راجع متغيرات Upstash.'
        : 'تعذر تحميل بيانات الأكواد. تحقق من اتصال قاعدة البيانات وإعداداتها.' });
  }
};
