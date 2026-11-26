import test from 'node:test';
import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import {configuredProvider,signatureMatches,MockProvider} from '../src/payments/provider.js';
test('positive opt-in and test key mandatory; production always denies execution',()=>{
 for(const env of [{},{NODE_ENV:'production',PAYMENTS_ENABLED:'true',PAYMENT_PROVIDER:'mock'},{PAYMENTS_ENABLED:'true',PAYMENT_PROVIDER:'razorpay-test',RAZORPAY_KEY_ID:'rzp_live_fake'}]) assert.throws(()=>configuredProvider(env));
});
test('signature authenticates exact bytes including whitespace',()=>{
 const body=Buffer.from('{"test": true}'), key='fixture-only',sig=createHmac('sha256',key).update(body).digest('hex');
 assert.equal(signatureMatches(body,sig,key),true);
 assert.equal(signatureMatches('{"test":true}',sig,key),false);
 assert.equal(signatureMatches(body,'invalid',key),false);
});
test('mock order cannot verify or settle',async()=>{
 const mock=new MockProvider(); assert.equal(await mock.order('receipt'),'mock_receipt');
 assert.throws(()=>mock.verifyCheckout());assert.throws(()=>mock.verifyWebhook());await assert.rejects(mock.fetch());
});
