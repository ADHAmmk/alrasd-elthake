const crypto=require('crypto');
const{
 SUBSCRIPTION_AMOUNT_CENTS,createPaymobRequest,checkPaymobStartRate,setPaymobOrderId,paymobRequestIdForOrder,
 completePaymobRequest,failPaymobRequest
}=require('./school-code-service');

const PAYMOB_URL='https://accept.paymob.com';
const HMAC_FIELDS=[
 'amount_cents','created_at','currency','error_occured','has_parent_transaction','id',
 'integration_id','is_3d_secure','is_auth','is_capture','is_refunded','is_standalone_payment',
 'is_voided','order.id','owner','pending','source_data.pan','source_data.sub_type',
 'source_data.type','success'
];

function config(env){
 const apiKey=String(env.PAYMOB_API_KEY||'').trim();
 const integrationId=String(env.PAYMOB_WALLET_INTEGRATION_ID||'').trim();
 const hmacSecret=String(env.PAYMOB_HMAC_SECRET||'').trim();
 const appBaseUrl=String(env.APP_BASE_URL||'').trim().replace(/\/+$/,'');
 const missing=[];
 if(!apiKey)missing.push('PAYMOB_API_KEY');
 if(!/^\d+$/.test(integrationId))missing.push('PAYMOB_WALLET_INTEGRATION_ID');
 if(!hmacSecret)missing.push('PAYMOB_HMAC_SECRET');
 if(!appBaseUrl)missing.push('APP_BASE_URL');
 if(missing.length)throw Object.assign(new Error('إعداد الدفع ناقص على الخادم. أضف المتغيرات: '+missing.join('، ')),{status:503,code:'PAYMOB_CONFIG'});
 let parsedUrl;
 try{parsedUrl=new URL(appBaseUrl)}catch(error){throw Object.assign(new Error('عنوان الموقع غير صالح لإعداد بوابة الدفع.'),{status:503,code:'PAYMOB_CONFIG'})}
 const localHost=['localhost','127.0.0.1','::1'].includes(parsedUrl.hostname);
 if(parsedUrl.protocol!=='https:'&&!(parsedUrl.protocol==='http:'&&localHost))throw Object.assign(new Error('عنوان الموقع غير صالح لإعداد بوابة الدفع.'),{status:503,code:'PAYMOB_CONFIG'});
 return{apiKey,integrationId,hmacSecret,returnUrl:appBaseUrl+'/?payment=return'};
}

async function paymobPost(path,payload,fetchImpl=fetch){
 let response;
 try{
  response=await fetchImpl(PAYMOB_URL+path,{
   method:'POST',
   headers:{'Content-Type':'application/json'},
   body:JSON.stringify(payload),
   signal:AbortSignal.timeout(20000)
  });
 }catch(error){
  throw Object.assign(new Error('تعذر الاتصال ببوابة الدفع.'),{code:'PAYMOB_NETWORK',paymentStage:path});
 }
 let result;
 try{result=await response.json()}catch(error){throw Object.assign(new Error('استجابة غير صالحة من بوابة الدفع.'),{code:'PAYMOB_RESPONSE'})}
 if(!response.ok)throw Object.assign(new Error('رفضت بوابة الدفع إنشاء العملية.'),{code:'PAYMOB_PROVIDER',providerStatus:response.status});
 return result;
}

function normalizeEgyptianMobile(value){
 let digits=String(value||'').replace(/[^\d]/g,'');
 if(digits.startsWith('0020'))digits=digits.slice(2);
 if(digits.startsWith('20'))digits='0'+digits.slice(2);
 if(!/^01[0125]\d{8}$/.test(digits))throw Object.assign(new Error('أدخل رقم هاتف مصريًا صحيحًا مرتبطًا بمحفظة Vodafone Cash.'),{status:400});
 return'+2'+digits;
}

function hmacValue(obj,path){
 return path.split('.').reduce((value,key)=>value&&value[key]!==undefined?value[key]:'',obj);
}

function verifyPaymobHmac(obj,received,secret){
 if(!obj||typeof received!=='string'||!/^[a-f0-9]{128}$/i.test(received))return false;
 const value=HMAC_FIELDS.map(field=>String(hmacValue(obj,field))).join('');
 const expected=crypto.createHmac('sha512',secret).update(value).digest();
 const supplied=Buffer.from(received,'hex');
 return expected.length===supplied.length&&crypto.timingSafeEqual(expected,supplied);
}

async function startWalletPayment(store,body,env=process.env,fetchImpl=fetch,ip='unknown'){
 const settings=config(env);
 const phone=normalizeEgyptianMobile(body?.phone);
 await checkPaymobStartRate(store,ip);
 const request=await createPaymobRequest(store,body);
 try{
  const auth=await paymobPost('/api/auth/tokens',{api_key:settings.apiKey},fetchImpl);
  if(typeof auth.token!=='string'||!auth.token)throw Object.assign(new Error('تعذر بدء جلسة الدفع.'),{code:'PAYMOB_RESPONSE'});
  const order=await paymobPost('/api/ecommerce/orders',{
   auth_token:auth.token,
   delivery_needed:false,
   merchant_order_id:request.requestId,
   amount_cents:SUBSCRIPTION_AMOUNT_CENTS,
   currency:'EGP',
   items:[{name:'School subscription',amount_cents:SUBSCRIPTION_AMOUNT_CENTS,description:'School subscription',quantity:1}]
  },fetchImpl);
  if(!Number.isInteger(order.id))throw Object.assign(new Error('تعذر إنشاء طلب الدفع.'),{code:'PAYMOB_RESPONSE'});
  await setPaymobOrderId(store,request.requestId,order.id);
  const head=String(body.school.head||'School').trim().split(/\s+/);
  const firstName=head.shift()||'School';
  const lastName=head.join(' ')||'School';
  const paymentKey=await paymobPost('/api/acceptance/payment_keys',{
   auth_token:auth.token,
   amount_cents:SUBSCRIPTION_AMOUNT_CENTS,
   expiration:1200,
   order_id:order.id,
   billing_data:{
    apartment:'NA',email:'NA',floor:'NA',first_name:firstName,last_name:lastName,
    street:'NA',building:'NA',phone_number:phone,shipping_method:'NA',
    postal_code:'NA',city:'NA',country:'EG',state:'NA'
   },
   currency:'EGP',
   integration_id:Number(settings.integrationId),
   lock_order_when_paid:true,
   redirection_url:settings.returnUrl
  },fetchImpl);
  if(typeof paymentKey.token!=='string'||!paymentKey.token)throw Object.assign(new Error('تعذر تجهيز بيانات الدفع.'),{code:'PAYMOB_RESPONSE'});
  const wallet=await paymobPost('/api/acceptance/payments/pay',{
   source:{identifier:phone,subtype:'WALLET'},
   payment_token:paymentKey.token
  },fetchImpl);
  let redirect;
  try{redirect=new URL(wallet.redirect_url)}catch(error){throw Object.assign(new Error('لم توفر بوابة الدفع رابط تأكيد صالحًا.'),{code:'PAYMOB_RESPONSE'})}
  const trustedHost=['paymob.com','paymobsolutions.com'].some(domain=>redirect.hostname===domain||redirect.hostname.endsWith('.'+domain));
  if(redirect.protocol!=='https:'||!trustedHost)throw Object.assign(new Error('رابط التأكيد الوارد من بوابة الدفع غير صالح.'),{code:'PAYMOB_RESPONSE'});
  return{token:request.token,status:request.status,redirectUrl:redirect.toString()};
 }catch(error){
   const uncertainWalletStart=error.code==='PAYMOB_NETWORK'&&error.paymentStage==='/api/acceptance/payments/pay';
   if(!uncertainWalletStart)await failPaymobRequest(store,request.requestId,'');
  throw error;
 }
}

async function processWebhook(store,payload,env=process.env){
 const settings=config(env),obj=payload?.obj;
 if(!verifyPaymobHmac(obj,payload?.hmac,settings.hmacSecret))throw Object.assign(new Error('توقيع إشعار الدفع غير صحيح.'),{status:401});
 if(String(obj.integration_id)!==settings.integrationId)throw Object.assign(new Error('معرّف تكامل الدفع غير مطابق.'),{status:400});
 const orderId=String(obj.order?.id||'');
 const transactionId=String(obj.id||'');
 if(!/^\d+$/.test(orderId)||! /^\d+$/.test(transactionId))throw Object.assign(new Error('بيانات معاملة الدفع غير مكتملة.'),{status:400});
 const requestId=await paymobRequestIdForOrder(store,orderId);
 if(!requestId)throw Object.assign(new Error('طلب الدفع غير موجود.'),{status:404});
 if(obj.pending===true)return{status:'pending'};
 if(obj.success===true&&obj.error_occured===false&&obj.is_refunded===false&&obj.is_voided===false&&String(obj.source_data?.type).toLowerCase()==='wallet'){
  const request=await completePaymobRequest(store,requestId,{
   id:transactionId,
   amountCents:Number(obj.amount_cents),
   currency:String(obj.currency)
  });
  return{status:request.status,code:request.code||null};
 }
 const request=await failPaymobRequest(store,requestId,transactionId);
 return{status:request.status};
}

module.exports={startWalletPayment,processWebhook,normalizeEgyptianMobile,verifyPaymobHmac};
