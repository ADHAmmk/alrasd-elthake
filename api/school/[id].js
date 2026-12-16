const {INDEX_KEY,command,pipeline,schoolKey}=require('../../lib/redis-store');

module.exports=async function handler(req,res){
 const id=req.query?.id;
 if(typeof id!=='string'||!id||id.length>512)return res.status(400).json({error:'Invalid school id'});

 if(req.method==='GET'){
  try{
   const record=await command(['GET',schoolKey(id)]);
   if(!record)return res.status(404).json({error:'School not found'});
   return res.status(200).json(JSON.parse(record));
  }catch(error){
   console.error('Unable to load school:',error.message);
   return res.status(error.code==='UPSTASH_CONFIG'?503:500).json({error:'School service unavailable'});
  }
 }

 if(req.method==='PUT'){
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
