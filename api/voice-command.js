const ACTIONS = ['set_grade','mark_absent','clear_grade','clear_student','next_student','previous_student','review','save','stop','unknown'];

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) return res.status(503).json({ error: 'لم يتم إعداد مفتاح الذكاء الاصطناعي على الخادم.' });

  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch { return res.status(400).json({ error: 'بيانات الطلب غير صحيحة.' }); }
  }
  const utterance = String(body?.utterance || '').trim();
  const fields = Array.isArray(body?.fields) ? body.fields.slice(0, 12) : [];
  const student = String(body?.student || '').slice(0, 100);
  const students = Math.max(0, Math.min(1000, Number(body?.studentCount) || 0));
  if (!utterance || utterance.length > 500 || !fields.length) return res.status(400).json({ error: 'لم يصل كلام أو بيانات خانات الرصد بشكل صحيح.' });

  const schema = {
    type: 'object', additionalProperties: false,
    properties: {
      actions: { type: 'array', items: {
        type: 'object', additionalProperties: false,
        properties: {
          action: { type: 'string', enum: ACTIONS },
          field: { type: 'string' },
          value: { type: 'number' },
          target_student: { type: 'string' },
          explanation: { type: 'string' }
        },
        required: ['action','field','value','target_student','explanation']
      }},
      reply: { type: 'string' }
    }, required: ['actions','reply']
  };

  const instructions = `أنت مفسر أوامر صوتية لبرنامج رصد درجات مدرسي باللغة العربية المصرية. مهمتك تحويل كلام المستخدم إلى أفعال من القائمة المحددة فقط، ولا تنفذ شيئاً بنفسك. أعد JSON مطابقاً للمخطط.\nالأفعال: set_grade لتسجيل/تعديل درجة، mark_absent لتسجيل الطالب الحالي غائباً، clear_grade لمسح خانة الدرجة الحالية أو المحددة، clear_student لمسح كل درجات الطالب الحالي، next_student للانتقال للتالي، previous_student للسابق، review لعرض درجات الطالب، save للحفظ، stop لإيقاف الاستماع، unknown إذا كان الكلام غير واضح أو خارج وظائف الرصد.\nالخانات المتاحة وحدودها: ${JSON.stringify(fields)}\nالطالب الحالي: ${student}. عدد الطلاب: ${students}.\nعند ذكر خانة ودرجة، ضع اسم الخانة كما هو في field والدرجة رقماً في value. إذا لم يذكر المستخدم خانة وكان السياق لا يكفي، استخدم unknown. لا تخترع درجة أو خانة. إذا طلب المستخدم مسح كل درجات الطالب فاختر clear_student. إذا قال الطالب غائب فاختر mark_absent. لا تغيّر طالباً آخر ولا تفترض اسماً غير مذكور. يمكن إرجاع أكثر من فعل إذا احتوى الكلام على أكثر من طلب واضح. اترك field وtarget_student نصاً فارغاً عند عدم الحاجة، واجعل value صفراً عند عدم الحاجة. اجعل reply جملة عربية قصيرة توضح ما فهمته.`;

  try {
    const response = await fetch('https://api.openai.com/v1/responses', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: process.env.OPENAI_VOICE_MODEL || 'gpt-4o-mini',
        instructions,
        input: utterance,
        text: { format: { type: 'json_schema', name: 'voice_grade_actions', strict: true, schema } },
        max_output_tokens: 500
      }),
      signal: AbortSignal.timeout(20000)
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      console.error('OpenAI voice command error:', response.status, data?.error?.code || data?.error?.type || 'unknown');
      return res.status(502).json({ error: 'تعذر فهم الأمر الآن. حاول مرة أخرى.' });
    }
    const outputText = (data.output || []).flatMap(item => item.content || []).find(item => item.type === 'output_text')?.text;
    if (!outputText) return res.status(502).json({ error: 'لم يصل تفسير صالح للأمر.' });
    const parsed = JSON.parse(outputText);
    if (!Array.isArray(parsed.actions) || parsed.actions.length > 8) return res.status(502).json({ error: 'نتيجة الأمر غير صالحة.' });
    for (const item of parsed.actions) {
      if (!ACTIONS.includes(item.action) || typeof item.field !== 'string' || typeof item.value !== 'number' || typeof item.target_student !== 'string') {
        return res.status(502).json({ error: 'نتيجة الأمر غير مكتملة.' });
      }
    }
    return res.status(200).json(parsed);
  } catch (error) {
    console.error('Voice command request failed:', error.name || error.message);
    return res.status(502).json({ error: 'حدث خطأ في الاتصال بخدمة فهم الصوت.' });
  }
};
