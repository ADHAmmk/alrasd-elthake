const{createRedisStore}=require('../lib/school-code-service');
const{processWebhook}=require('../lib/paymob-service');

module.exports=async function handler(req,res){
 if(req.method!=='POST'){
  res.setHeader('Allow','POST');
  return res.status(405).json({error:'Method not allowed'});
 }
 try{
  let body=req.body;
  if(Buffer.isBuffer(body))body=body.toString('utf8');
  if(typeof body==='string'){
   try{body=JSON.parse(body)}catch(error){return res.status(400).json({error:'Invalid JSON'})}
  }
  if(!body||typeof body!=='object'||Array.isArray(body))return res.status(400).json({error:'Invalid JSON'});
  const result=await processWebhook(createRedisStore(),{...body,hmac:req.query?.hmac||body?.hmac});
  return res.status(200).json(result);
 }catch(error){
  if(error.status)return res.status(error.status).json({error:error.message});
  console.error('Unable to process Paymob webhook:',error.code||error.message);
  return res.status(error.code==='PAYMOB_CONFIG'||error.code==='UPSTASH_CONFIG'?503:500).json({error:'تعذر معالجة إشعار الدفع.'});
 }
};
