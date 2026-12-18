const{createRedisStore,requestStatus}=require('../lib/school-code-service');

module.exports=async function handler(req,res){
 if(req.method!=='GET'){
  res.setHeader('Allow','GET');
  return res.status(405).json({error:'Method not allowed'});
 }
 const authorization=String(req.headers.authorization||'');
 const token=authorization.match(/^Bearer ([a-f0-9]{64})$/i)?.[1];
 if(!token)return res.status(401).json({error:'رابط متابعة غير صالح.'});
 try{
  return res.status(200).json(await requestStatus(createRedisStore(),token));
 }catch(error){
  if(error.status)return res.status(error.status).json({error:error.message});
  console.error('Unable to load school code request status:',error.message);
  return res.status(error.code==='UPSTASH_CONFIG'?503:500).json({error:'تعذر الاستعلام عن الطلب.'});
 }
};
