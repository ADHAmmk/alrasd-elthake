const{createRedisStore,processPaymobNotification}=require('../lib/school-code-service');
const{getPaymobConfig}=require('../lib/paymob');

module.exports=async function handler(req,res){
 if(req.method!=='POST'){
  res.setHeader('Allow','POST');
  return res.status(405).json({error:'Method not allowed'});
 }
 try{
  const config=getPaymobConfig(process.env);
  let body=req.body;
  if(typeof body==='string'){
   try{body=JSON.parse(body)}catch(error){return res.status(400).json({error:'Invalid JSON'})}
  }
  const result=await processPaymobNotification(createRedisStore(),body,req.query?.hmac,config);
  return res.status(200).json({received:true,...result});
 }catch(error){
  if(error.status)return res.status(error.status).json({error:error.message});
  if(error.code==='PAYMOB_CONFIG')return res.status(503).json({error:'Paymob callback is not configured.'});
  console.error('Unable to process Paymob callback:',error.message);
  return res.status(500).json({error:'Unable to process Paymob callback.'});
 }
};
