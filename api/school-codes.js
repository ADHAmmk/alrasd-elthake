const{
 createRedisStore,authorizeAdmin,listAdminData,reviewRequest
}=require('../lib/school-code-service');

module.exports=async function handler(req,res){
 if(req.method!=='POST'){
  res.setHeader('Allow','POST');
  return res.status(405).json({error:'Method not allowed'});
 }
 try{
  let body=req.body;
  if(typeof body==='string'){
   try{body=JSON.parse(body)}catch(error){return res.status(400).json({error:'Invalid JSON'})}
  }
  const store=createRedisStore();
  const forwarded=String(req.headers['x-forwarded-for']||req.socket?.remoteAddress||'unknown').split(',')[0].trim();
  await authorizeAdmin(store,body?.password,forwarded,process.env.SCHOOL_CODES_PASSWORD);
  if(body.action==='list'){
   // Backfill a unique reserved code for every school already saved in the shared school registry.
   const ids=await command(['SMEMBERS',INDEX_KEY]);
   if(Array.isArray(ids)&&ids.length){
    const rows=await pipeline(ids.map(id=>['GET',schoolKey(id)]));
    for(const raw of rows){if(!raw)continue;try{const saved=JSON.parse(raw),school=saved.school||{};await registerSchool(store,{school});}catch(error){if(error.status!==400)throw error;}}
   }
   return res.status(200).json(await listAdminData(store));
  }
  if(body.action==='activate-school'){
   if(typeof body.schoolId!=='string'||!body.schoolId)return res.status(400).json({error:'المدرسة غير محددة.'});
   const result=await activateSchoolCode(store,body.schoolId);
   return res.status(200).json({status:'approved',code:result.code});
  }
  if(body.action==='approve'||body.action==='reject'){
   if(typeof body.requestId!=='string'||!/^[a-f0-9]{32}$/.test(body.requestId))return res.status(400).json({error:'طلب غير صالح.'});
   const request=await reviewRequest(store,body.requestId,body.action);
   return res.status(200).json({status:request.status,code:request.code||null});
  }
  return res.status(400).json({error:'الإجراء غير صالح.'});
 }catch(error){
  if(error.status)return res.status(error.status).json({error:error.message});
  console.error('Unable to access school codes:',error.message);
  return res.status(error.code==='UPSTASH_CONFIG'?503:500).json({error:'تعذر تحميل بيانات الأكواد.'});
 }
};
