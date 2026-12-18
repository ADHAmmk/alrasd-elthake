const crypto=require('crypto');
const fs=require('fs');
const path=require('path');
const {command,pipeline}=require('./redis-store');
const {SUBSCRIPTION_AMOUNT_CENTS,createPaymobCheckout,verifyPaymobHmac}=require('./paymob');

const PREFIX='rasd1:school-codes:';
const ACCESS_TOKEN_TTL=60*60*24*30;
const PAYMENT_RECORD_TTL=60*60*24*365;
const PAYMENT_LOCK_TTL=60*60;
const SADAT={
 dir:'الدقهلية',
 adm:'إدارة السنبلاوين التعليمية',
 sch:'مدرسة السادات الثانوية للبنين'
};
const schoolId=school=>[school.dir,school.adm,school.sch]
 .map(value=>String(value||'').trim().toLowerCase().replace(/\s+/g,'_'))
 .filter(Boolean).join('__');
const SADAT_ID=schoolId(SADAT);
const key=(name,value)=>PREFIX+name+(value===undefined?'':':'+value);
const hash=value=>crypto.createHash('sha256').update(value).digest('hex');
const clean=value=>String(value||'').trim();

function validateSchoolDetails(school){
 if(!school||typeof school!=='object'||Array.isArray(school))throw Object.assign(new Error('أكمل بيانات المدرسة أولاً.'),{status:400});
 const details={};
 for(const field of ['dir','adm','sch','level','head']){
  details[field]=clean(school[field]);
  if(!details[field]||details[field].length>160)throw Object.assign(new Error('بيانات المدرسة غير مكتملة أو طويلة.'),{status:400});
 }
 if(!['ابتدائي','إعدادي','ثانوي'].includes(details.level))throw Object.assign(new Error('المرحلة التعليمية غير صحيحة.'),{status:400});
 return details;
}

function validateSubmission(body){
 const details=validateSchoolDetails(body?.school);
 const reference=clean(body.reference);
 if(!/^[A-Za-z0-9_-]{4,80}$/.test(reference))throw Object.assign(new Error('اكتب رقم العملية كما يظهر في إيصال التحويل.'),{status:400});
 return{school:details,schoolId:schoolId(details),reference};
}

function createRedisStore(){
 return{
  async get(name){const value=await command(['GET',name]);if(value===null||value===undefined)return null;try{return JSON.parse(value)}catch(e){return value}},
  async set(name,value,ttl){const args=['SET',name,JSON.stringify(value)];if(ttl)args.push('EX',String(ttl));await command(args)},
  async setIfAbsent(name,value,ttl){const args=['SET',name,JSON.stringify(value),'NX'];if(ttl)args.push('EX',String(ttl));return(await command(args))==='OK'},
  async delete(name){await command(['DEL',name])},
  async increment(name){return Number(await command(['INCR',name]))},
  async addMember(name,value){await command(['SADD',name,String(value)])},
  async removeMember(name,value){await command(['SREM',name,String(value)])},
  async members(name){return(await command(['SMEMBERS',name]))||[]},
  async getMany(names){if(!names.length)return[];return pipeline(names.map(name=>['GET',name])).then(values=>values.map(value=>{if(value===null||value===undefined)return null;try{return JSON.parse(value)}catch(e){return value}}))}
 };
}

function createFileStore(file){
 const read=()=>{try{return JSON.parse(fs.readFileSync(file,'utf8'))||{}}catch(e){if(e.code==='ENOENT')return{};throw e}};
 const write=data=>{
  fs.mkdirSync(path.dirname(file),{recursive:true});
  const temp=file+'.tmp';
  fs.writeFileSync(temp,JSON.stringify(data,null,2),'utf8');
  fs.renameSync(temp,file);
 };
 return{
  async get(name){return read()[name]??null},
  async set(name,value){const data=read();data[name]=value;write(data)},
  async setIfAbsent(name,value){const data=read();if(Object.prototype.hasOwnProperty.call(data,name))return false;data[name]=value;write(data);return true},
  async delete(name){const data=read();delete data[name];write(data)},
  async increment(name){const data=read();data[name]=(Number(data[name])||0)+1;write(data);return data[name]},
  async addMember(name,value){const data=read(),members=new Set(data[name]||[]);members.add(String(value));data[name]=[...members];write(data)},
  async removeMember(name,value){const data=read();data[name]=(data[name]||[]).filter(item=>item!==String(value));write(data)},
  async members(name){return read()[name]||[]},
  async getMany(names){const data=read();return names.map(name=>data[name]??null)}
 };
}

async function submitRequest(store,body){
 const{school,schoolId:id,reference}=validateSubmission(body);
 const referenceKey=key('reference',hash(reference.toLowerCase()));
 const requestId=crypto.randomBytes(16).toString('hex');
 const token=crypto.randomBytes(32).toString('hex');
 const request={id:requestId,schoolId:id,school,reference,createdAt:new Date().toISOString(),status:'pending'};
 if(!await store.setIfAbsent(referenceKey,requestId))throw Object.assign(new Error('رقم العملية مستخدم في طلب سابق.'),{status:409});
 try{
  await store.set(key('request',requestId),request,60*60*24*365);
  await store.set(key('token',hash(token)),requestId,60*60*24*365);
  await store.addMember(key('requests'),requestId);
  await store.addMember(key('pending'),requestId);
 }catch(error){await store.delete(referenceKey);throw error}
 return{token,status:'pending'};
}

function validateWalletPhone(value){
 const compact=String(value||'').replace(/[\s()-]/g,'');
 const international=compact.startsWith('+20')?compact:'+20'+compact.replace(/^0/,'');
 if(!/^\+201[0125]\d{8}$/.test(international)){
  throw Object.assign(new Error('أدخل رقم محفظة مصريًا صحيحًا يبدأ بـ 010 أو 011 أو 012 أو 015.'),{status:400});
 }
 return international;
}

function validatePaymentEmail(value){
 const email=clean(value);
 if(email.length>254||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)){
  throw Object.assign(new Error('أدخل بريدًا إلكترونيًا صحيحًا لاستكمال بيانات الدفع.'),{status:400});
 }
 return email;
}

function paymentLockKey(id){return key('payment-lock',hash(id))}

async function releasePaymentLock(store,request){
 const lockKey=paymentLockKey(request.schoolId),lock=await store.get(lockKey);
 if(lock?.requestId===request.id)await store.delete(lockKey);
}

async function createPaymobPayment(store,body,config,fetchImpl){
 const school=validateSchoolDetails(body?.school);
 const phoneNumber=validateWalletPhone(body?.phoneNumber);
 const email=validatePaymentEmail(body?.email);
 const id=schoolId(school);
 const assigned=await store.get(key('by-school',hash(id)));
 if(assigned)throw Object.assign(new Error('هذه المدرسة لديها كود بالفعل. أدخل كود المدرسة بدل الدفع مرة أخرى.'),{status:409});

 const requestId=crypto.randomBytes(16).toString('hex');
 const token=crypto.randomBytes(32).toString('hex');
 const lockKey=paymentLockKey(id),lock={requestId,expiresAt:Date.now()+PAYMENT_LOCK_TTL*1000};
 let locked=await store.setIfAbsent(lockKey,lock,PAYMENT_LOCK_TTL);
 if(!locked){
  const previous=await store.get(lockKey);
  if(previous?.expiresAt<=Date.now()){
   await store.delete(lockKey);
   locked=await store.setIfAbsent(lockKey,lock,PAYMENT_LOCK_TTL);
  }
 }
 if(!locked)throw Object.assign(new Error('لدى هذه المدرسة عملية دفع قيد التنفيذ. انتظر نتيجتها قبل بدء عملية أخرى.'),{status:409});
 const request={
  id:requestId,source:'paymob',schoolId:id,school,
  amountCents:SUBSCRIPTION_AMOUNT_CENTS,currency:'EGP',
  createdAt:new Date().toISOString(),status:'pending'
 };
 try{
  await store.set(key('request',requestId),request,PAYMENT_RECORD_TTL);
  await store.set(key('token',hash(token)),requestId,PAYMENT_RECORD_TTL);
 }catch(error){
  await store.delete(key('request',requestId));
  await store.delete(key('token',hash(token)));
  await releasePaymentLock(store,request);
  throw error;
 }
 try{
  const checkout=await createPaymobCheckout({requestId,school,phoneNumber,email,config,fetchImpl});
  request.orderId=checkout.orderId;
  await store.set(key('request',requestId),request,PAYMENT_RECORD_TTL);
  return{token,status:request.status,checkoutUrl:checkout.checkoutUrl};
 }catch(error){
  request.status='failed';
  request.failureReason=error.code==='PAYMOB_CONFIG'?'configuration':'provider';
  await store.set(key('request',requestId),request,PAYMENT_RECORD_TTL);
  await releasePaymentLock(store,request);
  throw error;
 }
}

async function requestStatus(store,token){
 if(typeof token!=='string'||! /^[a-f0-9]{64}$/.test(token))throw Object.assign(new Error('طلب غير صالح.'),{status:400});
 const requestId=await store.get(key('token',hash(token)));
 if(!requestId)throw Object.assign(new Error('انتهت صلاحية رابط الطلب أو أنه غير صالح.'),{status:404});
 const request=await store.get(key('request',requestId));
 if(!request)throw Object.assign(new Error('لم يتم العثور على الطلب.'),{status:404});
 return{status:request.status,code:request.status==='approved'?request.code:null};
}

async function processPaymobNotification(store,payload,hmac,config){
 if(payload?.type!=='TRANSACTION')return{ignored:true};
 if(!verifyPaymobHmac(payload,hmac,config.hmacSecret))throw Object.assign(new Error('Invalid Paymob callback signature.'),{status:401});
 const transaction=payload.obj;
 const order=transaction.order||{};
 const requestId=clean(order.merchant_order_id);
 if(!/^[a-f0-9]{32}$/.test(requestId))throw Object.assign(new Error('Paymob callback has no valid order reference.'),{status:400});
 const request=await store.get(key('request',requestId));
 if(!request||request.source!=='paymob')throw Object.assign(new Error('Paymob order was not found.'),{status:404});
 if(!/^\d+$/.test(String(order.id||''))||
  String(transaction.integration_id)!==String(config.integrationId)||
  (request.orderId&&String(order.id)!==String(request.orderId))||
  transaction.currency!=='EGP'||
  Number(transaction.amount_cents)!==request.amountCents||
  Number(order.amount_cents)!==request.amountCents){
  if(request.status!=='approved'){
   request.status='failed';
   request.failureReason='payment-mismatch';
   await store.set(key('request',requestId),request,PAYMENT_RECORD_TTL);
   await releasePaymentLock(store,request);
  }
  return{status:request.status};
 }

 const successful=transaction.success===true&&transaction.pending===false&&
  transaction.error_occured===false&&transaction.is_voided!==true&&
  transaction.is_refund!==true&&transaction.is_refunded!==true;
 if(!successful){
  if(request.status!=='approved'){
   request.status='failed';
   request.failureReason='declined';
   await store.set(key('request',requestId),request,PAYMENT_RECORD_TTL);
   await releasePaymentLock(store,request);
  }
  return{status:request.status};
 }

 const transactionId=String(transaction.id||'');
 if(!/^\d+$/.test(transactionId))throw Object.assign(new Error('Paymob transaction ID is invalid.'),{status:400});
 const transactionKey=key('payment-transaction',transactionId);
 const existingRequestId=await store.get(transactionKey);
 if(existingRequestId&&existingRequestId!==requestId)throw Object.assign(new Error('Paymob transaction was already used.'),{status:409});
 if(!existingRequestId&&!await store.setIfAbsent(transactionKey,requestId,60*60*24*365)){
  const assignedRequestId=await store.get(transactionKey);
  if(assignedRequestId!==requestId)throw Object.assign(new Error('Paymob transaction was already used.'),{status:409});
 }

 if(request.status!=='approved'){
  request.code=await issueCode(store,request);
  request.status='approved';
  request.paidAt=new Date().toISOString();
  request.transactionId=transactionId;
  await store.set(key('request',requestId),request,PAYMENT_RECORD_TTL);
  await store.addMember(key('codes'),request.code);
 }
 await releasePaymentLock(store,request);
 return{status:request.status,code:request.code};
}

async function createSchoolAccess(store,body,ip){
 const school=validateSchoolDetails(body?.school),id=schoolId(school),code=clean(body.code);
 const attemptsKey=key('access-attempts',hash(ip||'unknown')),now=Date.now(),attempts=await store.get(attemptsKey);
 if(attempts&&attempts.resetAt>now&&attempts.count>=5)throw Object.assign(new Error('توقفت محاولات الدخول مؤقتًا. حاول بعد 15 دقيقة.'),{status:429});
 const assigned=await store.get(key('by-school',hash(id)));
 const record=await store.get(key('code',code));
 if(!/^\d{4}$/.test(code)||assigned!==code||record?.schoolId!==id){
  const count=attempts&&attempts.resetAt>now?attempts.count+1:1;
  await store.set(attemptsKey,{count,resetAt:now+15*60*1000},15*60);
  throw Object.assign(new Error('كود المدرسة غير صحيح لهذه المدرسة.'),{status:401});
 }
 await store.delete(attemptsKey);
 const token=crypto.randomBytes(32).toString('hex'),expiresAt=Date.now()+ACCESS_TOKEN_TTL*1000;
 await store.set(key('access',hash(token)),{schoolId:id,expiresAt},ACCESS_TOKEN_TTL);
 return{token,expiresAt,schoolId:id};
}

async function createAdminAccess(store,password,ip,expectedPassword){
 await authorizeAdmin(store,password,ip,expectedPassword);
 const token=crypto.randomBytes(32).toString('hex'),expiresAt=Date.now()+ACCESS_TOKEN_TTL*1000;
 await store.set(key('access',hash(token)),{schoolId:'*',isAdmin:true,expiresAt},ACCESS_TOKEN_TTL);
 return{token,expiresAt};
}

async function authorizeSchoolAccess(store,token,id){
 if(typeof token!=='string'||! /^[a-f0-9]{64}$/i.test(token))throw Object.assign(new Error('يلزم كود دخول صالح.'),{status:401});
 const access=await store.get(key('access',hash(token)));
 if(!access||typeof access!=='object'||!Number.isFinite(access.expiresAt)||access.expiresAt<=Date.now())throw Object.assign(new Error('انتهت صلاحية الدخول. أدخل كود المدرسة مجددًا.'),{status:401});
 if(access.isAdmin===true)return;
 if(access.schoolId!==id)throw Object.assign(new Error('كود الدخول لا يخص هذه المدرسة.'),{status:403});
}

async function issueCode(store,request){
 const bySchoolKey=key('by-school',hash(request.schoolId));
 const existing=await store.get(bySchoolKey);
 if(existing){
  await store.setIfAbsent(key('code',existing),{code:existing,schoolId:request.schoolId,school:request.school,issuedAt:new Date().toISOString()});
  await store.addMember(key('codes'),existing);
  return existing;
 }
 const isSadat=request.schoolId===SADAT_ID;
 for(let attempt=0;attempt<100;attempt++){
  const code=isSadat?'3003':String(crypto.randomInt(3004,10000));
  const record={code,schoolId:request.schoolId,school:request.school,issuedAt:new Date().toISOString()};
  if(!await store.setIfAbsent(key('code',code),record)){
   const assigned=await store.get(key('code',code));
   if(assigned?.schoolId===request.schoolId){
    const linked=await store.setIfAbsent(bySchoolKey,code);
    if(linked||await store.get(bySchoolKey)===code){await store.addMember(key('codes'),code);return code}
    return store.get(bySchoolKey);
   }
   if(isSadat)throw Object.assign(new Error('كود 3003 مستخدم بالفعل لمدرسة أخرى.'),{status:409});
   continue;
  }
  if(!await store.setIfAbsent(bySchoolKey,code)){
   const assigned=await store.get(bySchoolKey);
   if(assigned===code){await store.addMember(key('codes'),code);return code}
   await store.delete(key('code',code));
   return assigned;
  }
  await store.addMember(key('codes'),code);
  return code;
 }
 throw Object.assign(new Error('تعذر إنشاء كود مدرسة فريد. حاول مرة أخرى.'),{status:503});
}

async function reviewRequest(store,requestId,action){
 if(!['approve','reject'].includes(action))throw Object.assign(new Error('الإجراء غير صالح.'),{status:400});
 const request=await store.get(key('request',requestId));
 if(!request)throw Object.assign(new Error('لم يتم العثور على طلب المدرسة.'),{status:404});
 if(request.source==='paymob')throw Object.assign(new Error('يتم اعتماد مدفوعات Paymob تلقائيًا بعد تأكيدها.'),{status:409});
 if(request.status==='approved')return{...request,code:request.code};
 if(request.status==='rejected')return request;
 if(action==='approve'){
  request.code=await issueCode(store,request);
  request.status='approved';
 }else request.status='rejected';
 request.reviewedAt=new Date().toISOString();
 await store.set(key('request',requestId),request,60*60*24*365);
 await store.removeMember(key('pending'),requestId);
 return request;
}

async function listAdminData(store){
 const[pendingIds,codeIds]=await Promise.all([store.members(key('pending')),store.members(key('codes'))]);
 const[requests,codes]=await Promise.all([
  store.getMany(pendingIds.map(id=>key('request',id))),
  store.getMany(codeIds.map(code=>key('code',code)))
 ]);
 return{
  pending:requests.filter(item=>item?.status==='pending').map(({id,school,reference,createdAt})=>({id,school,reference,createdAt})),
  codes:codes.filter(Boolean).map(({code,school,issuedAt})=>({code,school:school.sch,level:school.level,issuedAt})).sort((a,b)=>a.code.localeCompare(b.code,'en',{numeric:true}))
 };
}

async function authorizeAdmin(store,password,ip,expectedPassword){
 if(!expectedPassword)throw Object.assign(new Error('كلمة مرور قسم الأكواد غير مضبوطة على الخادم.'),{status:503});
 const attemptsKey=key('admin-attempts',hash(ip||'unknown'));
 const now=Date.now(),attempts=await store.get(attemptsKey);
 if(attempts&&attempts.resetAt>now&&attempts.count>=5)throw Object.assign(new Error('تم إيقاف المحاولات مؤقتًا. حاول بعد 15 دقيقة.'),{status:429});
 const supplied=Buffer.from(String(password||'')),expected=Buffer.from(String(expectedPassword));
 const valid=supplied.length===expected.length&&crypto.timingSafeEqual(supplied,expected);
 if(!valid){
  const count=attempts&&attempts.resetAt>now?attempts.count+1:1;
  await store.set(attemptsKey,{count,resetAt:now+15*60*1000},15*60);
  throw Object.assign(new Error('كلمة المرور غير صحيحة.'),{status:401});
 }
 await store.delete(attemptsKey);
}

module.exports={createRedisStore,createFileStore,schoolId,submitRequest,createPaymobPayment,processPaymobNotification,requestStatus,createSchoolAccess,createAdminAccess,authorizeSchoolAccess,reviewRequest,listAdminData,authorizeAdmin};
