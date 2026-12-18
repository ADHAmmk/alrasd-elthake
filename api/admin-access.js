const{createRedisStore,createAdminAccess}=require('../lib/school-code-service');

module.exports=async function handler(req,res){
 if(req.method!=='POST'){
  res.setHeader('Allow','POST');
  return res.status(405).json({error:'Method not allowed'});
 }
 let body=req.body;
 if(typeof body==='string'){
  try{body=JSON.parse(body)}catch(error){return res.status(400).json({error:'Invalid JSON'})}
 }
 try{
  const ip=String(req.headers['x-forwarded-for']||req.socket?.remoteAddress||'unknown').split(',')[0].trim();
  return res.status(200).json(await createAdminAccess(createRedisStore(),body?.password,ip,process.env.SCHOOL_CODES_PASSWORD));
 }catch(error){
  if(error.status)return res.status(error.status).json({error:error.message});
  console.error('Unable to verify administrator access:',error.message);
  return res.status(error.code==='UPSTASH_CONFIG'?503:500).json({error:'تعذر التحقق من دخول المسؤول الآن.'});
 }
};
