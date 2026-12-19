const crypto = require('crypto');
const { createRedisStore, authorizeSchoolAccess } = require('../lib/school-code-service');

const PAGES = ['dashboard','admin','teachers','manager','classes','subjects','students','assign','grading','reports','logs','rasd','gate','chg'];
const PAGE_NAMES = {
  dashboard:'الرئيسية', admin:'إدارة البرنامج', teachers:'المعلمين',
  manager:'متابعة مدير المدرسة', classes:'الفصول الدراسية', subjects:'المواد الدراسية',
  students:'الطلاب', assign:'توزيع المواد', grading:'إعدادات الرصد',
  reports:'التقارير والتصدير', logs:'سجل العمليات', rasd:'رصد الدرجات',
  gate:'تسجيل الدخول', chg:'تغيير الرمز السري'
};

function jsonError(res, status, message) {
  return res.status(status).json({ error: message });
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return jsonError(res, 405, 'Method not allowed');
  }

  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) return jsonError(res, 503, 'لم يتم إعداد مفتاح الذكاء الاصطناعي على الخادم.');

  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); }
    catch { return jsonError(res, 400, 'بيانات الطلب غير صحيحة.'); }
  }

  const message = String(body?.message || '').trim();
  const schoolId = String(body?.schoolId || '').trim();
  const context = body?.context && typeof body.context === 'object' ? body.context : {};
  if (!message || message.length > 1200) return jsonError(res, 400, 'اكتب طلبًا واضحًا لا يتجاوز 1200 حرف.');
  if (!schoolId || schoolId.length > 512) return jsonError(res, 400, 'اختر المدرسة أولاً ثم افتح المساعد.');

  const token = String(req.headers.authorization || '').match(/^Bearer ([a-f0-9]{64})$/i)?.[1];
  if (!token) return jsonError(res, 401, 'سجّل الدخول إلى المدرسة أو المسؤول أولاً.');

  let store;
  try {
    store = req.siteAssistantStore || createRedisStore();
    await authorizeSchoolAccess(store, token, schoolId);
    const attempts = await store.increment('rasd1:site-assistant:rate:' + crypto.createHash('sha256').update(token).digest('hex'), 300);
    if (attempts > 30) return jsonError(res, 429, 'استخدمت عددًا كبيرًا من الطلبات. انتظر خمس دقائق ثم حاول مرة أخرى.');
  } catch (error) {
    if (error.status) return jsonError(res, error.status, error.message);
    console.error('Site assistant authorization failed:', error.message);
    return jsonError(res, error.code === 'UPSTASH_CONFIG' ? 503 : 500, 'تعذر التحقق من صلاحية الدخول الآن.');
  }

  const page = PAGES.includes(String(context.page || '')) ? String(context.page) : 'dashboard';
  const controls = Array.isArray(context.controls) ? context.controls.slice(0, 80).filter(item =>
    item && typeof item.id === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(item.id) &&
    typeof item.label === 'string'
  ).map(item => ({ id: item.id, label: item.label.slice(0, 100), type: String(item.type || '').slice(0, 20) })) : [];
  const safeContext = {
    page,
    pageName: PAGE_NAMES[page],
    schoolName: String(context.schoolName || '').slice(0, 160),
    controls
  };

  const schema = {
    type: 'object',
    additionalProperties: false,
    properties: {
      reply: { type: 'string' },
      actions: {
        type: 'array',
        maxItems: 5,
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            type: { type: 'string', enum: ['navigate', 'focus', 'fill'] },
            target: { type: 'string' },
            value: { type: 'string' },
            reason: { type: 'string' }
          },
          required: ['type', 'target', 'value', 'reason']
        }
      }
    },
    required: ['reply', 'actions']
  };

  const instructions = `أنت مساعد برنامج الرصد الذكي، تتحدث بالعربية المصرية الواضحة وبأسلوب بسيط.
مهمتك مساعدة المستخدم في فهم البرنامج والتنقل بين صفحاته وتحديد الخانات الظاهرة وملئها عند طلب واضح.
السياق الحالي: ${JSON.stringify(safeContext)}
الصفحات المسموح التنقل إليها: ${JSON.stringify(PAGE_NAMES)}
الأفعال المتاحة فقط:
1) navigate: الانتقال إلى صفحة من القائمة، ويكون target هو معرف الصفحة بالضبط.
2) focus: تحديد/التركيز على عنصر ظاهر في قائمة controls، ويكون target هو id كما ورد بالضبط.
3) fill: وضع قيمة نصية في عنصر إدخال ظاهر في قائمة controls، ويكون target هو id كما ورد بالضبط، وvalue هي القيمة المطلوبة حرفيًا.
لا تخترع معرفات عناصر أو صفحات. لا تستخدم fill لكلمات المرور أو الملفات أو الأكواد السرية أو بيانات الدفع أو الموافقات. لا تنفذ حذفًا أو اعتماد دفع أو إصدار أكواد أو تغيير صلاحيات أو إضافة/حذف مدارس أو طلاب أو معلمين أو تعديل بيانات جماعية. لا تدّع تنفيذ أي شيء غير الأفعال الثلاثة المتاحة. إذا كان الطلب غامضًا فاسأل سؤالًا واحدًا واضحًا وأعد actions فارغة. إذا كان الطلب يحتاج وظيفة غير متاحة، اشرح ذلك بوضوح وقل إنك تستطيع حاليًا التنقل وتحديد الخانات وملأ الخانات الظاهرة فقط. قبل اقتراح fill تأكد أن المستخدم ذكر القيمة والهدف بوضوح. لا تملأ خانة لمجرد أن المستخدم يسأل عنها. اجعل الرد قصيرًا ومباشرًا.`;

  try {
    const response = await fetch('https://api.openai.com/v1/responses', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: process.env.OPENAI_ASSISTANT_MODEL || process.env.OPENAI_VOICE_MODEL || 'gpt-4o-mini',
        instructions,
        input: message,
        text: { format: { type: 'json_schema', name: 'site_assistant_response', strict: true, schema } },
        max_output_tokens: 700
      }),
      signal: AbortSignal.timeout(20000)
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      console.error('OpenAI site assistant error:', response.status, data?.error?.code || data?.error?.type || 'unknown');
      return jsonError(res, 502, 'تعذر تشغيل المساعد الآن. حاول مرة أخرى.');
    }
    const output = (data.output || []).flatMap(item => item.content || []).find(item => item.type === 'output_text')?.text;
    if (!output) return jsonError(res, 502, 'لم يصل رد صالح من المساعد.');
    const parsed = JSON.parse(output);
    if (typeof parsed.reply !== 'string' || !Array.isArray(parsed.actions) || parsed.actions.length > 5) {
      return jsonError(res, 502, 'استجابة المساعد غير مكتملة.');
    }
    const allowed = new Set(controls.map(item => item.id));
    parsed.actions = parsed.actions.filter(action => {
      if (!action || !['navigate','focus','fill'].includes(action.type) || typeof action.target !== 'string' || typeof action.value !== 'string') return false;
      if (action.type === 'navigate') return PAGES.includes(action.target);
      return allowed.has(action.target) && action.target !== 'adminEntryPassword' && action.target !== 'schoolCodesPassword';
    });
    return res.status(200).json({ reply: parsed.reply.slice(0, 1200), actions: parsed.actions });
  } catch (error) {
    console.error('Site assistant request failed:', error.name || error.message);
    return jsonError(res, 502, 'حدث خطأ أثناء الاتصال بخدمة الذكاء الاصطناعي.');
  }
};
