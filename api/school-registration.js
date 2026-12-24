const {createRedisStore,registerSchool,listRegisteredSchools}=require('../lib/school-code-service');
const VALID_LEVELS = new Set(['إعدادي', 'ثانوي', 'ابتدائي']);

module.exports=async function handler(req,res){
 try{
  const store=createRedisStore();
  if(req.method==='GET'){
   const level=req.query?.level==null?null:String(req.query.level);
   if(level!==null&&!VALID_LEVELS.has(level))return res.status(400).json({error:'المرحلة التعليمية غير صحيحة.'});
   return res.status(200).json(await listRegisteredSchools(store,level));
  }
  if(req.method!=='POST'){
   res.setHeader('Allow','GET, POST');
   return res.status(405).json({error:'Method not allowed'});
  }
  let body=req.body;
  if(typeof body==='string'){try{body=JSON.parse(body)}catch(e){return res.status(400).json({error:'Invalid JSON'});}}
  return res.status(201).json(await registerSchool(store,body));
 }catch(error){
  if(error.status)return res.status(error.status).json({error:error.message});
  console.error('School registration failed:',error.message);
  return res.status(error.code==='UPSTASH_CONFIG'?503:500).json({error:'تعذر تسجيل المدرسة الآن. حاول مرة أخرى.'});
 }
};
