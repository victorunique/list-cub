
'use strict';
const paths={
 basket:'M3 9h18l-2 11H5L3 9Zm-1 0h20M6 9l4-6m8 6-4-6M9 14l2 2 4-4',
 plus:'M5 12h14M12 5v14',minus:'M5 12h14',check:'M5 12l5 5 9-10',close:'M5 5l14 14m0-14L5 19',
 sync:'M6 18a5 5 0 0 1-1-9.9A7 7 0 0 1 18.5 9 4.5 4.5 0 1 1 18 18M9 13l2 2 4-4',
 offline:'M3 3l18 18M7 8a6 6 0 0 0-1 11h10M11 5q6-1 7 5 6 1 3 7',
 lock:'M5 10h14v11H5zM8 10V7a4 4 0 0 1 8 0v3M12 14v3',
 settings:'M3 6h5m4 0h9M3 18h10m4 0h4M8 4h4v4H8zM13 16h4v4h-4z',
 lists:'M8 6h13M8 12h13M8 18h13M3 6h.5M3 12h.5M3 18h.5',
 more:'M5 12h.1m6.9 0h.1m6.9 0h.1', down:'M6 9l6 6 6-6',right:'M9 6l6 6-6 6',
 camera:'M3 7h4l2-3h6l2 3h4v13H3zM16 13a4 4 0 1 1-8 0 4 4 0 1 1 8 0',
 mic:'M9 5a3 3 0 0 1 6 0v6a3 3 0 0 1-6 0zM5 10v1a7 7 0 0 0 14 0v-1M12 18v4',
 finish:'M4 21V4q4-2 8 0t8 0v10q-4 2-8 0t-8 0',
 bin:'M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7',
 copy:'M8 8h12v13H8zM4 16V3h11',edit:'M15 5l4 4M4 20l5-1L21 7l-4-4L5 15z',
 home:'M2 11l10-8 10 8M5 10v10h14V10M10 20v-6h4v6',
 clock:'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 7v5l3 2',
 gift:'M3 9h18v4H3zM5 13v8h14v-8M12 9v12M12 9Q3 9 6 4q3-3 6 5 3-8 6-5 3 5-6 5',
 sun:'M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1 1m12 12 1 1M5 19l1-1M18 6l1-1',
 move:'M8 3v18m-4-14 4-4 4 4m4 14V3m-4 14 4 4 4-4',
 back:'M20 12H4m7-7-7 7 7 7'
};
const $=s=>document.querySelector(s),app=$('#app'),dlg=$('#sheet'),notice=$('#notice');
const esc=x=>String(x??'').replace(/[<>&"']/g,c=>({'<':'&lt;','>':'&gt;','&':'&amp;','"':'&quot;',"'":'&#39;'}[c]));
const icon=i=>`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${i==='more'?3.6:2}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${paths[i]}"/></svg>`;
const btn=(a,t,i='',cl='',label='')=>`<button type="button" class="${cl}" data-a="${a}"${label?` aria-label="${esc(label)}" title="${esc(label)}"`:''}>${i?icon(i):''}${t}</button>`;
const brand=`<span class="brand"><span class="mark">${icon('basket')}</span>ListCub</span>`;
const field=(label,id,val='',attr='')=>`<label class="field">${label}<input id="${id}" value="${esc(val)}" ${attr}></label>`;
const photo='assets/milk.png',cub='<img alt="" src="assets/cub.png">';
let serial=0;
function item(name,q=0,u='',b=0,note='',out=false,image=''){return {id:++serial,name,q,u,b,note,out,image}}
let lists=[{name:'Weekly shop',icon:'basket',items:[
 item('Whole milk',3,'cartons',2,'1 litre each',false,photo),
 item('Sourdough',1,'loaf'),item('Blueberries',250,'g'),item('Free-range eggs',12,'',0,'Large'),item('Peanut butter',1,'jar',0,'',true),
 item('Bananas',6,'',6),item('Pasta',500,'g',500),item('Olive oil',1,'bottle',1)]},
 {name:'Home essentials',icon:'home',items:[item('Washing powder',1,'box'),item('Kitchen roll',2,'packs'),item('Dish soap')]},
 {name:'Picnic',icon:'sun',items:[item('Strawberries',500,'g'),item('Napkins'),item('Lemonade',3,'bottles'),item('Paper cups',8)]},
 {name:'Birthday gifts',pin:'123456',icon:'gift',items:[item('Sketchbook'),item('Telescope')]}];
let L=lists[0],openBought=false,offline=false,awake=false,locked=false,timer,undoFn,submitFn,draft='',pinTarget=null;
const done=x=>x.b===(x.q||1),nleft=l=>l.items.filter(x=>!done(x)).length;
const num=x=>Math.round(x*1000)/1000,amount=(q,u)=>`${num(q)}${u?' '+esc(q===1?({cartons:'carton',bottles:'bottle',packs:'pack'}[u]||u):u):''}`;
const find=id=>L.items.find(x=>x.id===+id);
function toast(t,undo){clearTimeout(timer);undoFn=undo;notice.innerHTML=`<div class="toast row">${esc(t)}${undo?btn('undo','Undo'):''}</div>`;timer=setTimeout(clearToast,5200)}
function clearToast(){notice.innerHTML='';undoFn=null}
function modal(title,content,submit,fn){
 clearToast();submitFn=fn;
 dlg.innerHTML=`<form><div class="spread top"><h2 id="modalTitle">${esc(title)}</h2>${btn('close','','close','','Close')}</div>${content}<p hidden id="error" role="alert"></p>${submit?`<button class="btn ${submit.startsWith('!')?'red':'primary'} full">${esc(submit.replace(/^!/,''))}</button>`:''}</form>`;
 if(!dlg.open)dlg.showModal();dlg.scrollTop=0;
 dlg.querySelector('input:not([type=checkbox]):not([type=file]), textarea, .top button')?.focus({preventScroll:true});
}
function err(t){const e=$('#error');e.hidden=false;e.textContent=t;e.style.color='var(--danger)';e.scrollIntoView({block:'nearest'})}
dlg.onsubmit=e=>{e.preventDefault();submitFn?.()};
dlg.addEventListener('close',()=>{if(!dlg.open){dlg.innerHTML='';submitFn=null}});
function nav(){return `<nav class="listnav" aria-label="My lists"><h2 class="navtitle desktop">My lists</h2>`+lists.map((l,i)=>btn('list:'+i,`<span class="fill">${l.pin?'Private list':esc(l.name)}</span>${l.pin?'':`<b>${nleft(l)}</b>`}`,l.pin?'lock':l.icon,'navitem '+(L===l?'chosen':''))).join('')+btn('new','New list','plus','new')+'</nav>'}
function itemHTML(x){
 const state=done(x)?'done':x.b?'partial':'',id=x.id;
 const q=state==='partial'?`${x.b} / ${x.q}<small>${num(x.q-x.b)} left</small>`:amount(x.q,x.u);
 return `<div class="item ${state}">
 ${btn('check:'+id,`<span>${done(x)?icon('check'):''}</span>`,'','tick '+state,(done(x)?'Uncheck ':'Buy ')+x.name)}
 <button class="name" data-a="edit:${id}" aria-label="Edit ${esc(x.name)}"><strong>${esc(x.name)}</strong>${x.note?`<small>${esc(x.note)}</small>`:''}${x.out?'<small class="label">Unavailable</small>':''}</button>
 ${x.image?btn('photo:'+id,`<img alt="" src="${esc(x.image)}">`,'','photo','View photo of '+x.name):''}
 ${x.q?btn('qty:'+id,`<span>${q}</span>`,'','qty '+state,`${x.name} · ${x.b} of ${x.q} ${x.u} bought. Update quantity`):''}
 </div>`
}
function draw(){
 if(locked){app.innerHTML=`<div class="lockpage"><div class="lockbox">${brand}${cub}<h1>Welcome back</h1><p>Enter your family passcode.</p><form id="unlock"><input type="password" class="text pin" aria-label="Passcode" placeholder="••••••" autocomplete="off" required><button class="btn primary full">Unlock</button></form><p class="small" id="hint">Demo passcode · 123456</p></div></div>`;
 $('#unlock').onsubmit=e=>{e.preventDefault();if($('.pin').value!=='123456'){$('#hint').textContent='Try the demo passcode 123456.';return}locked=false;draw()};return}
 let t=L?.items.length||0,n=L?nleft(L):0,b=t-n;
 const group=xs=>`<div class="group">${xs.map(itemHTML).join('')}</div>`;
 const main=L?`<section class="hero"><h1>${esc(L.name)}</h1><p>${t?`${b} of ${t} bought &nbsp;·&nbsp; ${n} left`:'Ready for a new shop'}</p><div class="progress"><div style="width:${t?100*b/t:0}%"></div></div>${cub}${btn('menu','','more','more','List options')}</section>
 ${offline?'<div class="banner warn">Offline · Ticks and quantities stay on this device.</div>':''}
 <div class="bar"><form class="composer" id="composer">${btn('add','','plus','primary add','Add item or details')}<textarea id="entry" rows="1" placeholder="Add an item…" aria-label="Add an item" ${offline?'disabled':''}>${esc(draft)}</textarea>${btn('camera','','camera','','Add a photo')}${btn('voice','','mic','','Voice input')}</form></div>
 <div class="section spread"><h2>To buy <span class="num">${n}</span></h2>${t?btn('finish','Finish shopping','finish','finish'):''}</div>
 ${n?group(L.items.filter(x=>!done(x))):`<div class="empty"><h2>${t?'All picked up!':'What do we need?'}</h2><p>${t?'Finish shopping to clear the bought items.':'Type an item, paste a list or add a photo.'}</p>${t?'':btn('add','Add an item','plus','btn primary')}</div>`}
 ${b?btn('purchased',`Purchased <span class="num">${b}</span>`,openBought?'down':'right','bought'):''}
 ${openBought&&b?group(L.items.filter(done)):''}`:`<div class="empty">${cub}<h1>My lists</h1>${nav()}</div>`;
 app.innerHTML=`<div class="shell"><header><div class="row">${btn('lists','','lists','mobile','My lists')}${brand}</div><div class="controls">${btn('sync',offline?'Offline':'Synced',offline?'offline':'sync','state '+(offline?'off':''))}${btn('lock','','lock','lock','Lock app')}${btn('settings','','settings','','Settings')}</div></header>
 <div class="layout"><aside>${nav()}</aside><main>${main}</main></div></div>`;
 const input=$('#entry');if(input){
 input.oninput=()=>{draft=input.value;input.style.height='44px';input.style.height=Math.min(120,input.scrollHeight)+'px'};
 input.onkeydown=e=>{if(e.key==='Enter'&&!e.shiftKey&&!e.isComposing){e.preventDefault();quick()}};
 $('#composer').onsubmit=e=>{e.preventDefault();quick()};
 }
}
function next(l){dlg.close();clearToast();L=l;openBought=false;draft='';draw();scrollTo(0,0)}
function change(t,fn){dlg.close();const ref=L,before=L.items.map(x=>({...x}));fn();draw();toast(t,()=>{if(ref===L){L.items=before;draw()}})}
function qty(x){
 modal(x.name,`<div class="pale spread"><span>On your list</span><strong>${amount(x.q,x.u)}</strong></div><div class="centre"><strong>How many did you get?</strong><div class="step">${btn('dec','','minus','secondary','Decrease')}<input inputmode="decimal" aria-label="Bought" value="${x.b}" id="got">${btn('inc','','plus','secondary','Increase')}</div><strong id="remaining" class="ink"></strong></div>
 ${offline?'':`<label class="line"><input type="checkbox" id="out" ${x.out?'checked':''}>The rest is unavailable</label>`}`,'Update quantity',()=>{
 let v=Number($('#got').value);if(!$('#got').value.trim()||!Number.isFinite(v)||v<0||v>x.q||num(v)!==v)return err('Use a number from 0 to '+x.q+' with up to 3 decimal places.');
 change('Quantity updated',()=>{x.b=v;x.out=v<x.q&&($('#out')?.checked??x.out)})
 });
 $('#got').oninput=()=>{let q=num(x.q-Number($('#got').value));$('#remaining').innerHTML=q===0?'All bought':q>0&&q<=x.q?amount(q,x.u)+' left':'Check the quantity';if($('#out'))$('#out').disabled=q===0};
 $('#got').oninput()
}
function finish(){
 const gone=L.items.filter(done),part=L.items.filter(x=>!done(x)&&x.b),keep=nleft(L);
 modal('Finish shopping?',`<p>Remove bought items and keep what you still need.</p><div class="pale"><div class="spread"><span>Remove</span><strong>${gone.length} bought</strong></div><div class="spread"><span>Keep</span><strong>${keep} remaining</strong></div></div>
 ${part.length?'<strong>Still to buy</strong>'+part.map(x=>`<div class="spread"><p>${esc(x.name)}</p><strong>${amount(x.q-x.b,x.u)}</strong></div>`).join(''):''}
 <p class="small">Unavailable items will be ready to shop again. Removed items and photos cannot be restored.</p>`,'Finish shopping',()=>{
 L.items=L.items.filter(x=>!done(x));for(const x of L.items){x.q=num(x.q-x.b);x.b=0;x.out=false}next(L);toast(keep?keep+' left on your list':'List cleared')})
}
function parse(s){
 s=s.trim();const m=s.match(/^(\d+(?:\.\d{1,3})?)(?:\s*(kg|g|l|ml|pcs|packs?|bottles?|bags?|boxes|box|cartons?|loaf|jars?|cans?))?\s+(?:of\s+)?(.+)$/i);
 return m&&Number(m[1])?item(m[3],+m[1],m[2]||''):item(s)
}
function quick(){
 if(!draft.trim())return editor();
 let rows=draft.split(/[,\n，、]/).filter(s=>s.trim()).map(s=>s.trim());
 if(!rows.length)return;
 let xs=rows.map(parse),dup=xs.some((x,i)=>[...L.items,...xs.slice(0,i)].some(y=>y.name.toLowerCase()===x.name.toLowerCase()));
 function add(arr){draft='';L.items.push(...arr);dlg.close();draw();$('#entry').focus();toast(arr.length===1?'Item added':arr.length+' items added')}
 if(rows.length===1&&!dup)return add(xs);
 modal(dup?'Check your items':'Add items',`<p>${dup?'There are matching names. Edit or remove a line, or add it again.':'One item per line. Edit the list before adding.'}</p><label class="field">Items<textarea id="batch" rows="5">${esc(rows.join('\n'))}</textarea></label><div class="pale" id="batchView"></div>${btn('single','Keep as one item','','secondary btn')}`,dup?'Add anyway':'Add to list',()=>{const arr=read();if(arr.length)add(arr);else err('Enter at least one item.')});
 function read(){return $('#batch').value.split('\n').filter(s=>s.trim()).map(parse)}
 $('#batch').oninput=()=>$('#batchView').innerHTML=read().map(x=>`<div class="spread"><p>${esc(x.name)}</p><strong>${x.q?amount(x.q,x.u):''}</strong></div>`).join('');$('#batch').oninput()
}


function editor(x=null,camera=false){
 let pic=x?.image||'';
 modal(x?'Edit item':'Add item',field('Item name','nm',x?.name??draft,'placeholder="e.g. Apples"')+
 `<div class="two">${field('Quantity','qt',x?.q||'','inputmode="decimal" placeholder="Optional"')}${field('Unit','un',x?.u||'','placeholder="e.g. kg"')}</div>`+
 field('Note','note',x?.note||'','placeholder="Brand, size or flavour"')+
 `<div id="preview"></div><label class="field">Reference photo<input type="file" id="file" accept="image/*"></label>
 ${x?`<label class="line"><input id="out" type="checkbox" ${x.out?'checked':''} ${done(x)?'disabled':''}>Unavailable</label>
 <div class="two">${btn('up:'+x.id,'Move up','','secondary')}${btn('remove:'+x.id,'Delete','bin','danger')}</div>`:''}`,
 x?'Save changes':'Add item',()=>{
 const name=$('#nm').value.trim(),q=Number($('#qt').value),u=$('#un').value.trim();
 if(!name&&!pic)return err('Add a name or photo.');
 if(!Number.isFinite(q)||q<0||num(q)!==q||(q===0&&$('#qt').value.trim()))return err('Enter a positive quantity with up to 3 decimal places.');
 if(x?.b&&(q!==x.q||u!==x.u))return err('Reset the bought quantity before changing the amount or unit in this demo.');
 const data={name:name||'Untitled item',image:pic,q,u,note:$('#note').value.trim(),out:$('#out')?.checked||false};
 if(x)Object.assign(x,data);else{L.items.push({...item(name),...data});draft=''}
 dlg.close();draw();toast(x?'Changes saved':'Item added')
 });
 const refresh=()=>{$('#preview').innerHTML=pic?`<div class="spread"><img class="thumb" src="${esc(pic)}" alt="Reference"><button type="button" class="danger">Remove photo</button></div>`:'';if(pic)$('#preview button').onclick=()=>{pic='';$('#file').value='';refresh()}};
 refresh();$('#file').onchange=e=>{const f=e.target.files[0];if(f){pic=URL.createObjectURL(f);refresh()}};
 if(camera)$('#file').click()
}
function ask(t,p,label,cb){modal(t,`<p>${esc(p)}</p>`,label,()=>{dlg.close();cb()})}
function details(mode){
 const edit=mode==='rename',copy=mode==='copy';
 modal(edit?'List settings':copy?'Duplicate list':'New list',field('List name','nm',edit?L.name:copy?L.name+' copy':'','required')+
 `<label class="field">Keep for<select id="ttl">${['1 day','3 days','7 days','14 days','30 days','90 days','Never'].map(a=>`<option ${((edit||copy?L.ttl:'')||'14 days')===a?'selected':''}>${a}</option>`).join('')}</select></label>
 <p class="small">Counted from the last change to the list.</p>`+
 (edit?'':field(copy&&L.pin?'New private PIN':'Private PIN (optional)','newpin','','type="password" inputmode="numeric" pattern="[0-9]{6}" placeholder="6 digits" autocomplete="off" '+(copy&&L.pin?'required':''))+'<p class="small">Demo only. Do not enter a real PIN.</p>'),edit?'Save changes':copy?'Duplicate list':'Create list',()=>{
 const name=$('#nm').value.trim(),ttl=$('#ttl').value;if(!name)return err('Name your list.');
 if(edit){Object.assign(L,{name,ttl});next(L)}else{let l={name,ttl,icon:'lists',pin:$('#newpin').value,items:copy?L.items.map(x=>({...x,b:0,out:false,id:++serial})):[]};lists.push(l);next(l)}
 })
}
function showMenu(){modal('List options','<div class="menu">'+btn('rename','List settings','edit')+btn('copy','Duplicate list','copy')+btn('clear','Clear list','bin','danger')+btn('delete','Delete list','bin','danger')+'</div>')}
function settings(){modal('Settings',`<div class="menu">${btn('sync',`Connection <small>${offline?'Offline':'Online'}</small>`,'sync')}${btn('awake',`Keep screen awake <small>${awake?'On':'Off'}</small>`,'sun')}${btn('lock','Lock app','lock')}${btn('admin','Administration','settings')}${btn('reset','Reset demo','back')}</div><p class="small">Interactive demo · All data stays in this tab. Reload to reset.</p>`)}
function loginPrivate(l){
 if(offline){dlg.close();toast('Connect to open a private list');return}
 pinTarget=l;
 modal('Private list','<p>Enter the PIN for this list.</p>'+field('List PIN','code','','type="password" inputmode="numeric" maxlength="6" required autocomplete="off"')+'<p class="small">Sample list PIN · 123456</p>','Unlock list',()=>{
 if($('#code').value!==pinTarget.pin)return err('Incorrect PIN. Try again.');next(pinTarget)
 })
}
function connection(){
 modal('Connection',`<p>${offline?'Your changes are waiting to sync. Private lists are locked.':'Your list is up to date.'}</p><p class="small">Preview the shopping experience when the signal drops. This demo does not contact a server.</p>`,offline?'Simulate reconnect':'Simulate offline',()=>{
 offline=!offline;if(offline&&L?.pin)next(null);else{dlg.close();draw()}
 })
}
function handle(a){
 const [k,id]=a.split(':'),x=find(id);
 if(offline&&'add menu edit camera voice finish new remove clear delete copy rename admin'.split(' ').includes(k)){dlg.close();toast('Connect to make this change');return}
 switch(k){
 case 'close':dlg.close();break;
 case 'lists':modal('My lists',nav());break;
 case 'list':{const l=lists[+id];if(l.pin)loginPrivate(l);else next(l);break}
 case 'menu':showMenu();break;
 case 'settings':settings();break;
 case 'sync':connection();break;
 case 'admin':modal('Administration',`<p>Confirm your admin passcode to manage family access.</p>${field('Admin passcode','adminCode','','type="password" autocomplete="off"')}<p class="small">Demo code · 123456</p>`,'Continue',()=>{
 if($('#adminCode').value!=='123456')return err('Use the demo code.');
 modal('Family settings','<div class="pale">Access passcode<br>Admin passcode<br>Default expiry · 14 days<br>Import and export JSON<br>Sign out all devices</div><p class="small">Read-only preview. Private lists still require their own PIN.</p>')
 });break;
 case 'awake':awake=!awake;settings();break;
 case 'lock':locked=true;next(L?.pin?null:L);break;
 case 'reset':location.replace(location.href.split('#')[0]);location.reload();break;
 case 'purchased':openBought=!openBought;draw();break;
 case 'add':quick();break;
 case 'single':L.items.push(item(draft.trim()));draft='';dlg.close();draw();break;
 case 'voice':modal('Voice input','<p>Use keyboard dictation or try a sample transcript. Always review items before adding.</p><div class="pale">Milk, 12 eggs, 500g beef</div><p class="small">This demo does not record audio.</p>','Try sample',()=>{draft=[draft,'Milk, 12 eggs, 500g beef'].filter(Boolean).join('\n');quick()});break;
 case 'camera':editor(null,true);break;
 case 'edit':editor(x);break;
 case 'up':{let i=L.items.indexOf(x);if(i>0){L.items.splice(i,1);L.items.splice(i-1,0,x)}dlg.close();draw();break}
 case 'qty':qty(x);break;
 case 'dec':case 'inc':{const f=$('#got');f.value=num(Math.max(0,(+f.value||0)+(k==='dec'?-1:1)));f.oninput();break}
 case 'photo':modal(x.name,`<img class="bigphoto" alt="Reference photo" src="${esc(x.image)}">`);break;
 case 'check':change(done(x)?'Back on the list':'Marked as bought',()=>{x.b=done(x)?0:x.q||1;x.out=false});break;
 case 'undo':undoFn?.();clearToast();break;
 case 'finish':finish();break;
 case 'new':case 'rename':case 'copy':details(k);break;
 case 'remove':ask('Delete item?',x.name+' and its photo will be removed.','!Delete item',()=>{L.items=L.items.filter(y=>y!==x);draw()});break;
 case 'clear':ask('Clear list?','All items and photos will be removed. The list itself will stay.','!Clear list',()=>{L.items=[];next(L)});break;
 case 'delete':ask('Delete list?','The list, its items and all attached photos will be removed permanently.','!Delete list',()=>{lists=lists.filter(l=>l!==L);next(lists.find(l=>!l.pin)||null)});break
 }
}
document.addEventListener('click',e=>{let b=e.target.closest('[data-a]');if(b)handle(b.dataset.a)});
document.addEventListener('visibilitychange',()=>{if(document.hidden&&L?.pin)next(null)});
draw();

const scene=location.hash.slice(1);
if(scene==='quantity')qty(L.items[0]);
if(scene==='finish')finish();
if(scene==='private')loginPrivate(lists[3]);
if(scene==='lists')handle('lists');
if(scene==='lock')handle('lock');
if(scene==='settings')settings();
if(scene==='edit')editor(L.items[0]);
if(scene==='offline'){offline=true;draw()}
if(scene==='empty'){L={name:'Market run',icon:'basket',items:[]};lists.push(L);draw()}
if(scene==='purchased')handle('purchased');
