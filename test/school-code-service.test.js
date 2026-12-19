const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const{
 createFileStore,submitRequest,requestStatus,createSchoolAccess,createAdminAccess,authorizeSchoolAccess,reviewRequest,listAdminData,authorizeAdmin,registerSchool,listRegisteredSchools,activateSchoolCode
}=require('../lib/school-code-service');

class MemoryStore{
 constructor(){this.values=new Map()}
 async get(key){return this.values.get(key)??null}
 async set(key,value){this.values.set(key,value)}
 async setIfAbsent(key,value){if(this.values.has(key))return false;this.values.set(key,value);return true}
 async delete(key){this.values.delete(key)}
 async increment(key){const next=(Number(this.values.get(key))||0)+1;this.values.set(key,next);return next}
 async addMember(key,value){const members=new Set(this.values.get(key)||[]);members.add(String(value));this.values.set(key,[...members])}
 async removeMember(key,value){this.values.set(key,(this.values.get(key)||[]).filter(item=>item!==String(value)))}
 async members(key){return this.values.get(key)||[]}
 async getMany(keys){return keys.map(key=>this.values.get(key)??null)}
}

const sadat={school:{dir:'الدقهلية',adm:'إدارة السنبلاوين التعليمية',sch:'مدرسة السادات الثانوية للبنين',level:'ثانوي',head:'مدير المدرسة'},reference:'VC-3003-001'};
const other={school:{dir:'الدقهلية',adm:'إدارة أخرى',sch:'مدرسة جديدة',level:'ثانوي',head:'مدير المدرسة'},reference:'VC-OTHER-001'};

test('manual Vodafone Cash request records a fixed amount and remains pending for verification',async()=>{
 const store=new MemoryStore();
 await assert.rejects(submitRequest(store,{...other,reference:'abc'}),{status:400});
 const request=await submitRequest(store,other);
 const admin=(await listAdminData(store)).pending[0];
 assert.equal(admin.reference,other.reference);
 assert.equal(admin.amountCents,5000);
 assert.match(admin.code,/^\d{4}$/);
 assert.equal((await requestStatus(store,request.token)).paymentMethod,'vodafone-cash');
 assert.deepEqual(await requestStatus(store,request.token),{status:'pending',code:null,paymentMethod:'vodafone-cash'});
 assert.equal((await listAdminData(store)).codes.every(record=>record.active===false),true);
});

test('school code is withheld until manual approval and Sadat receives 3003',async()=>{
 const store=new MemoryStore(),request=await submitRequest(store,sadat);
 assert.deepEqual(await requestStatus(store,request.token),{status:'pending',code:null,paymentMethod:'vodafone-cash'});
 const admin=await listAdminData(store);
 const id=admin.pending[0].id;
 assert.equal((await reviewRequest(store,id,'approve')).code,'3003');
 assert.deepEqual(await requestStatus(store,request.token),{status:'approved',code:null,paymentMethod:'vodafone-cash'});
 assert.equal((await listAdminData(store)).codes[0].code,'3003');
});

test('a school that already has a code cannot submit another transfer request',async()=>{
 const store=new MemoryStore(),request=await submitRequest(store,sadat);
 const id=(await listAdminData(store)).pending[0].id;
 await reviewRequest(store,id,'approve');
 await assert.rejects(submitRequest(store,{...sadat,reference:'VC-3003-002'}),{status:409});
 assert.equal((await requestStatus(store,request.token)).code,null);
});

test('legacy Paymob requests are hidden and cannot be manually approved',async()=>{
 const store=new MemoryStore(),id='a'.repeat(32);
 const legacy={id,source:'paymob',schoolId:'legacy-school',school:other.school,reference:'OLD-1234',status:'pending'};
 await store.set('rasd1:school-codes:request:'+id,legacy);
 await store.addMember('rasd1:school-codes:pending',id);
 assert.equal((await listAdminData(store)).pending.length,0);
 await assert.rejects(reviewRequest(store,id,'approve'),{status:409});
});

test('new approved schools receive distinct four-digit codes above 3003',async()=>{
 const store=new MemoryStore();
 const first=await submitRequest(store,other);
 const second=await submitRequest(store,{...other,school:{...other.school,sch:'مدرسة أخرى'},reference:'VC-OTHER-002'});
 const pending=(await listAdminData(store)).pending;
 const codes=await Promise.all(pending.map(item=>reviewRequest(store,item.id,'approve')));
 assert.notEqual(codes[0].code,codes[1].code);
 assert.ok(codes.every(item=>/^[3-9]\d{3}$/.test(item.code)&&item.code!=='3003'));
 assert.equal((await requestStatus(store,first.token)).status,'approved');
 assert.equal((await requestStatus(store,second.token)).status,'approved');
});

test('a school cannot create duplicate manual transfer requests while one is pending',async()=>{
 const store=new MemoryStore();
 await submitRequest(store,other);
 await assert.rejects(submitRequest(store,{...other,reference:'VC-OTHER-003'}),{status:409});
 const requests=(await listAdminData(store)).pending;
 assert.equal(requests.length,1);
 const approved=await reviewRequest(store,requests[0].id,'approve');
 assert.match(approved.code,/^\d{4}$/);
 assert.equal((await listAdminData(store)).codes.length,1);
});

test('approved school codes create access tokens scoped to that school',async()=>{
 const store=new MemoryStore();
 await submitRequest(store,sadat);
 const id=(await listAdminData(store)).pending[0].id;
 await reviewRequest(store,id,'approve');
 const access=await createSchoolAccess(store,{school:sadat.school,code:'3003'});
 await authorizeSchoolAccess(store,access.token,access.schoolId);
 await assert.rejects(authorizeSchoolAccess(store,access.token,'different-school'),{status:403});
 await assert.rejects(createSchoolAccess(store,{school:other.school,code:'3003'}),{status:401});
});

test('school access code attempts are rate limited',async()=>{
 const store=new MemoryStore();
 await submitRequest(store,sadat);
 const id=(await listAdminData(store)).pending[0].id;
 await reviewRequest(store,id,'approve');
 for(let i=0;i<5;i++)await assert.rejects(createSchoolAccess(store,{school:sadat.school,code:'9999'},'127.0.0.1'),{status:401});
 await assert.rejects(createSchoolAccess(store,{school:sadat.school,code:'3003'},'127.0.0.1'),{status:429});
});

test('administrator can bypass school payment with the server password',async()=>{
 const store=new MemoryStore();
 const access=await createAdminAccess(store,'121212','127.0.0.1','121212');
 await authorizeSchoolAccess(store,access.token,'school-not-yet-paid');
 await assert.rejects(createAdminAccess(store,'wrong','127.0.0.1','121212'),{status:401});
});

test('file-backed ledger persists the approved school code',async()=>{
 const directory=fs.mkdtempSync(path.join(os.tmpdir(),'rasd-school-codes-'));
 try{
  const file=path.join(directory,'ledger.json');
  const store=createFileStore(file),request=await submitRequest(store,other);
  const id=(await listAdminData(store)).pending[0].id;
  await reviewRequest(store,id,'approve');
  const reopened=createFileStore(file);
  assert.equal((await requestStatus(reopened,request.token)).status,'approved');
  assert.equal((await listAdminData(reopened)).codes.length,1);
 }finally{fs.rmSync(directory,{recursive:true,force:true})}
});

test('duplicate payment references and rejected requests cannot yield a code',async()=>{
 const store=new MemoryStore(),first=await submitRequest(store,other);
 await assert.rejects(submitRequest(store,{...other,school:{...other.school,sch:'مدرسة ثالثة'}}),{status:409});
 const id=(await listAdminData(store)).pending[0].id;
 await reviewRequest(store,id,'reject');
 assert.deepEqual(await requestStatus(store,first.token),{status:'rejected',code:null,paymentMethod:'vodafone-cash'});
 assert.equal((await listAdminData(store)).codes.every(record=>record.active===false),true);
});


test('new school registration reserves a unique four-digit code visible only to admin until activation',async()=>{
 const store=new MemoryStore();
 const result=await registerSchool(store,{school:other.school});
 const directory=await listRegisteredSchools(store);
 assert.equal(directory.length,1);
 assert.equal(directory[0].sch,other.school.sch);
 const admin=await listAdminData(store);
 assert.equal(admin.codes.length,1);
 assert.match(admin.codes[0].code,/^\d{4}$/);
 assert.equal(admin.codes[0].active,false);
 await assert.rejects(createSchoolAccess(store,{school:other.school,code:admin.codes[0].code},'127.0.0.1'),{status:401});
 const activated=await activateSchoolCode(store,result.schoolId);
 assert.equal(activated.code,admin.codes[0].code);
 const access=await createSchoolAccess(store,{school:other.school,code:activated.code},'127.0.0.1');
 assert.ok(access.token);
 assert.equal((await listAdminData(store)).codes[0].active,true);
});

test('admin PIN attempts are rate limited on the server',async()=>{
 const store=new MemoryStore();
 for(let i=0;i<5;i++)await assert.rejects(authorizeAdmin(store,'wrong','127.0.0.1','121212'),{status:401});
 await assert.rejects(authorizeAdmin(store,'121212','127.0.0.1','121212'),{status:429});
});
