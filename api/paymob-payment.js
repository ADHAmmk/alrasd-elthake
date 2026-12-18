const{createRedisStore,createPaymobPayment}=require('../lib/school-code-service');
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
  const result=await createPaymobPayment(createRedisStore(),body,config);
  return res.status(201).json(result);
 }catch(error){
  if(error.status&&error.status<500)return res.status(error.status).json({error:error.message});
  if(error.code==='PAYMOB_CONFIG')return res.status(503).json({error:'خدمة الدفع غير مضبوطة بعد على الخادم.'});
  console.error('Unable to create Paymob checkout:',error.message);
  return res.status(503).json({error:'تعذر إنشاء رابط الدفع الآن. حاول مرة أخرى لاحقًا.'});
 }
};
