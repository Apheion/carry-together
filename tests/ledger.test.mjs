import { balances, hoursByMember, csv, payLink } from '../docs/ledger.js';
import assert from 'node:assert/strict';
const M=[{user_id:'d'},{user_id:'m'},{user_id:'j'}];
let L=balances(M,[{paid_by:'d',amount_cents:102000},{paid_by:'m',amount_cents:18000}],[]);
assert.equal(L.total,120000); assert.deepEqual(L.owes.map(o=>[o.from,o.to,o.cents]).sort(),[['j','d',40000],['m','d',22000]]);
L=balances(M,[{paid_by:'d',amount_cents:102000},{paid_by:'m',amount_cents:18000}],[{from_user:'j',to_user:'d',amount_cents:40000,status:'confirmed'},{from_user:'m',to_user:'d',amount_cents:22000,status:'sent'}]);
assert.deepEqual(L.owes.map(o=>[o.from,o.to,o.cents]),[['m','d',22000]]);
L=balances(M,[{paid_by:'d',amount_cents:100}],[]); // pennies under threshold
assert.equal(L.owes.length,0);
L=balances([{user_id:'d'}],[{paid_by:'d',amount_cents:5000}],[]); assert.equal(L.owes.length,0);
const h=hoursByMember(M,[{user_id:'d',entry_date:'2026-12-03',hours:'3.5'},{user_id:'d',entry_date:'2026-11-30',hours:4},{user_id:'j',entry_date:'2026-12-01',hours:null}],'2026-12');
assert.deepEqual(h,{d:3.5,m:0,j:0});
assert.equal(csv([['a','b,c','say "hi"']]),'a,"b,c","say ""hi"""');
assert.equal(payLink('Cash App','$danal',40000,'x'),'https://cash.app/$danal/400.00');
assert.equal(payLink('PayPal','paypal.me/danal',40000,'x'),'https://www.paypal.com/paypalme/danal/400.00');
assert.match(payLink('Venmo','@dana-l',40000,"Mom's care"),/^https:\/\/venmo\.com\/dana-l\?txn=pay&amount=400\.00&note=Mom/);
console.log('ledger tests passed');
