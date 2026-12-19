const{createRedisStore}=require('../lib/school-code-service');
const{startWalletPayment}=require('../lib/paymob-service');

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
  const ip=String(req.headers['x-forwarded-for']||req.socket?.remoteAddress||'unknown').split(',')[0].trim();
  const result=await startWalletPayment(createRedisStore(),body,process.env,fetch,ip);
  return res.status(201).json(result);
 }catch(error){
  if(error.status)return res.status(error.status).json({error:error.message});
  console.error('Unable to initiate Paymob wallet payment:',error.code||error.message);
  const unavailable=error.code==='PAYMOB_CONFIG'||error.code==='UPSTASH_CONFIG';
  return res.status(unavailable?503:502).json({error:unavailable?'بوابة الدفع غير مهيأة على الخادم.':'تعذر بدء الدفع الآن. حاول مرة أخرى بعد قليل.'});
 }
};
