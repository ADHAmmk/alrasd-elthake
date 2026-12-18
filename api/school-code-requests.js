const{createRedisStore,submitRequest}=require('../lib/school-code-service');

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
  const result=await submitRequest(createRedisStore(),body);
  return res.status(201).json(result);
 }catch(error){
  if(error.status)return res.status(error.status).json({error:error.message});
  console.error('Unable to create school code request:',error.message);
  return res.status(error.code==='UPSTASH_CONFIG'?503:500).json({error:'تعذر إرسال طلب الكود الآن.'});
 }
};
