const {INDEX_KEY,command,pipeline,schoolKey}=require('../../lib/redis-store');
const {createRedisStore,schoolId,authorizeSchoolAccess}=require('../../lib/school-code-service');

module.exports=async function handler(req,res){
 const id=req.query?.id;
 if(typeof id!=='string'||!id||id.length>512)return res.status(400).json({error:'Invalid school id'});

 if(req.method==='GET'){
  try{
   const token=String(req.headers.authorization||'').match(/^Bearer ([a-f0-9]{64})$/i)?.[1];
   await authorizeSchoolAccess(createRedisStore(),token,id);
   const record=await command(['GET',schoolKey(id)]);
   if(!record)return res.status(404).json({error:'School not found'});
   return res.status(200).json(JSON.parse(record));
  }catch(error){
   if(error.status)return res.status(error.status).json({error:error.message});
   console.error('Unable to load school:',error.message);
   return res.status(error.code==='UPSTASH_CONFIG'?503:500).json({error:'School service unavailable'});
  }
 }

 if(req.method==='PUT'){
  try{
   const token=String(req.headers.authorization||'').match(/^Bearer ([a-f0-9]{64})$/i)?.[1];
   await authorizeSchoolAccess(createRedisStore(),token,id);
  }catch(error){
   if(error.status)return res.status(error.status).json({error:error.message});
   console.error('Unable to authorize school update:',error.message);
   return res.status(error.code==='UPSTASH_CONFIG'?503:500).json({error:'School service unavailable'});
  }
  let data=req.body;
  try{
   if(typeof data==='string')data=JSON.parse(data);
  }catch(error){
   return res.status(400).json({error:'Invalid JSON'});
  }
  if(!data||typeof data!=='object'||Array.isArray(data)||!data.school||typeof data.school!=='object'||Array.isArray(data.school)){
   return res.status(400).json({error:'Invalid school data'});
  }
  const fields=['dir','adm','sch','head','level'];
  if(fields.some(field=>data.school[field]!==undefined&&typeof data.school[field]!=='string')){
   return res.status(400).json({error:'Invalid school details'});
  }
  if(schoolId(data.school)!==id)return res.status(403).json({error:'Access token is not valid for this school'});
  const normalized={
   ...data,
   school:{
    ...data.school,
    dir:data.school.dir||'',
    adm:data.school.adm||'',
    sch:data.school.sch||'',
    head:data.school.head||'',
    level:data.school.level||'ثانوي'
   }
  };
  try{
   await pipeline([
    ['SET',schoolKey(id),JSON.stringify(normalized)],
    ['SADD',INDEX_KEY,id]
   ]);
   return res.status(200).json({ok:true,id});
  }catch(error){
   console.error('Unable to save school:',error.message);
   return res.status(error.code==='UPSTASH_CONFIG'?503:500).json({error:'School service unavailable'});
  }
 }

 res.setHeader('Allow','GET, PUT');
 return res.status(405).json({error:'Method not allowed'});
};
