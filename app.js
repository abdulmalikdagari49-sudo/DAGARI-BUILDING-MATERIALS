const DB_KEY='dagari-building-materials-v1';
const categories=[
 ['Cement','🧱','Cement'],['Iron rods','⟂','Reinforcement'],['Roofing sheets','▰','Roofing'],['Nails & wires','⌘','Fasteners'],['Blocks & bricks','▦','Masonry'],['Sand & granite','◆','Aggregates'],['Plumbing','◉','Plumbing'],['Electrical','ϟ','Electrical'],['Paints','◒','Paint'],['Doors & windows','▥','Openings'],['Tiles','▦','Flooring'],['Ceiling','☰','Ceiling'],['Wood & timber','▤','Timber'],['Tools','⚒','Equipment'],['Other','＋','Materials']
];
const defaultSmsTemplates={newMonth:'Happy New Month, {customer_name}! Thank you for choosing {business_name}. We wish you a successful month.',newYear:'Happy New Year, {customer_name}! Thank you for choosing {business_name}. We wish you a prosperous year ahead.',eidFitr:'Happy Eid al-Fitr, {customer_name}! Warm wishes from {business_name}.',eidAdha:'Happy Eid al-Adha, {customer_name}! Warm wishes from {business_name}.',independenceDay:'Happy Nigeria Independence Day, {customer_name}! Best wishes from {business_name}.',christmas:'Merry Christmas, {customer_name}! Warm wishes from {business_name}.'};
const emptyDb={settings:{name:'DAGARI BUILDING MATERIALS',currency:'₦',address:'Opposite GMSS, Dengi, Kanam Local Government Area, Nigeria',phone:'09135697844',email:'abdulmalikdagari49@gmail.com',smsTemplates:{...defaultSmsTemplates}},products:[],customers:[],suppliers:[],sales:[],payments:[],expenses:[],orders:[],stockMovements:[],activityLog:[],dailyArchive:{}};
function normalizeState(state){const normalized={...structuredClone(emptyDb),...(state||{})};for(const key of ['products','customers','suppliers','sales','payments','expenses','orders','stockMovements','activityLog'])if(!Array.isArray(normalized[key]))normalized[key]=[];if(!normalized.dailyArchive||typeof normalized.dailyArchive!=='object'||Array.isArray(normalized.dailyArchive))normalized.dailyArchive={};normalized.settings={...emptyDb.settings,...(normalized.settings||{})};const templates=normalized.settings.smsTemplates;normalized.settings.smsTemplates={...defaultSmsTemplates,...(templates&&typeof templates==='object'&&!Array.isArray(templates)?templates:{})};delete normalized.admin;delete normalized.staff;return normalized}
let legacyDb=null;try{const stored=JSON.parse(localStorage.getItem(DB_KEY));if(stored){legacyDb=normalizeState(stored);localStorage.setItem(DB_KEY,JSON.stringify(legacyDb))}}catch(e){legacyDb=null}
let db=structuredClone(emptyDb);let cart=[];let supabaseClient=null;let cloudRevision=0;let cloudReady=false;let cloudPollTimer=null;let cloudWriterRunning=false;
const money=n=>new Intl.NumberFormat('en-NG',{style:'currency',currency:'NGN',maximumFractionDigits:2}).format(Number(n)||0).replace('NGN','₦');
const lagosDateKey=(date=new Date())=>{const parts=new Intl.DateTimeFormat('en-US',{timeZone:'Africa/Lagos',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(date).reduce((map,p)=>{if(p.type!=='literal')map[p.type]=p.value;return map},{});return `${parts.year}-${parts.month}-${parts.day}`};
const today=lagosDateKey;
const uid=(prefix)=>prefix+'-'+Date.now().toString(36).toUpperCase()+'-'+Math.random().toString(36).slice(2,6).toUpperCase();
function save(){localStorage.setItem(DB_KEY,JSON.stringify(db));renderAll();if(cloudReady){latestCloudSnapshot=structuredClone(db);flushCloudWrites()}}
function toast(message){const el=document.getElementById('toast');el.textContent=message;el.classList.add('show');setTimeout(()=>el.classList.remove('show'),2600)}
function cloudSnapshot(state){const snapshot=structuredClone(state);delete snapshot.admin;delete snapshot.staff;return snapshot}
function setCloudState(state){db=normalizeState(state);localStorage.setItem(DB_KEY,JSON.stringify(db));populateSettingsFields();renderAll()}
function isLoginActivity(event){return event&&event.type==='activity'&&['Administrator signed in','Shop staff signed in'].includes(event.action)}
function readStaffEvents(state){const archived=Object.values(state.dailyArchive||{}).reduce((all,events)=>all.concat(Array.isArray(events)?events:[]),[]);const byId=new Map();for(const event of [...(state.activityLog||[]),...archived])if(event&&event.user==='Shop staff'&&!isLoginActivity(event)&&typeof event.id==='string')byId.set(event.id,event);return [...byId.values()]}
function mergeUniqueRecords(target,incoming){const ids=new Set(target.map(record=>record.id));const added=[];for(const record of incoming)if(record&&typeof record.id==='string'&&!ids.has(record.id)){ids.add(record.id);target.push(record);added.push(record)}return added}
function mergeLegacyStaffRecords(remoteState,sourceState){
 const merged=normalizeState(remoteState);
 const events=readStaffEvents(sourceState);
 const saleIds=new Set(events.filter(event=>event.type==='sale'&&event.record&&event.record.id).map(event=>event.record.id));
 const movements=(sourceState.stockMovements||[]).filter(movement=>movement&&movement.responsible==='Shop staff'&&movement.reference);
 for(const movement of movements)saleIds.add(movement.reference);
 const customerIds=new Set(events.filter(event=>event.type==='customer-added'&&event.record&&event.record.id).map(event=>event.record.id));
 const orderIds=new Set(events.filter(event=>event.type==='order-added'&&event.record&&event.record.id).map(event=>event.record.id));
 let count=0;
 count+=mergeUniqueRecords(merged.customers,(sourceState.customers||[]).filter(record=>customerIds.has(record.id))).length;
 count+=mergeUniqueRecords(merged.orders,(sourceState.orders||[]).filter(record=>orderIds.has(record.id))).length;
 count+=mergeUniqueRecords(merged.sales,(sourceState.sales||[]).filter(record=>saleIds.has(record.id))).length;
 count+=mergeUniqueRecords(merged.payments,(sourceState.payments||[]).filter(record=>saleIds.has(record.saleId))).length;
 const newMovements=mergeUniqueRecords(merged.stockMovements,movements);
 for(const movement of newMovements){
  const product=merged.products.find(item=>item.id===movement.productId);
  const quantity=Number(movement.quantity);
  if(!product||!Number.isFinite(quantity)||Number(product.stock)+quantity<0)throw new Error(`Could not merge staff stock movement ${movement.id}; check the product and stock on the administrator device`);
  product.stock=Number(product.stock)+quantity;
 }
 count+=newMovements.length;
 count+=mergeUniqueRecords(merged.activityLog,events).length;
 for(const [date,dayEvents] of Object.entries(sourceState.dailyArchive||{})){
  const staffDay=(Array.isArray(dayEvents)?dayEvents:[]).filter(event=>event&&event.user==='Shop staff'&&!isLoginActivity(event));
  if(!staffDay.length)continue;
  if(!Array.isArray(merged.dailyArchive[date]))merged.dailyArchive[date]=[];
  count+=mergeUniqueRecords(merged.dailyArchive[date],staffDay).length;
 }
 return{state:merged,count};
}
async function fetchCloudState(){const{data,error}=await supabaseClient.rpc('dagari_get_state');if(error)throw error;return data}
let latestCloudSnapshot=null;let cloudPendingWrites=0;let cloudErrorNotified=false;let cloudSyncFailed=false;
async function handleRevokedMembership(error){if(!String(error&&error.message).includes('No Dagari account role is assigned')||!supabaseClient)return false;cloudReady=false;if(cloudPollTimer)clearInterval(cloudPollTimer);try{const{error:signOutError}=await supabaseClient.auth.signOut();if(signOutError)console.error('Could not sign out after Dagari access was revoked',signOutError)}catch(signOutError){console.error('Could not sign out after Dagari access was revoked',signOutError)}sessionStorage.removeItem('dagariRole');localStorage.removeItem(DB_KEY);sessionStorage.setItem('dagariAccessNotice','Your Dagari access was revoked. You have been signed out.');window.location.reload();return true}
async function flushCloudWrites(){if(cloudWriterRunning||!cloudReady)return;cloudWriterRunning=true;cloudPendingWrites++;try{while(latestCloudSnapshot&&cloudReady){const snapshot=latestCloudSnapshot;latestCloudSnapshot=null;const{data,error}=await supabaseClient.rpc('dagari_save_state',{p_state:cloudSnapshot(snapshot),p_expected_revision:cloudRevision});if(error){if(String(error.message).includes('STALE_STATE')){const latest=await fetchCloudState();cloudRevision=Number(latest.revision)||0;if(latest.initialized)setCloudState(latest.state);throw new Error('Another device updated the records. The latest cloud data has been loaded; repeat your last action if it did not appear.')}throw error}cloudRevision=Number(data.revision)||cloudRevision+1;document.getElementById('networkBadge').textContent='Cloud synced';cloudErrorNotified=false;cloudSyncFailed=false}}catch(error){if(await handleRevokedMembership(error))return;latestCloudSnapshot=null;cloudSyncFailed=true;document.getElementById('networkBadge').textContent='Sync error';toast(`Cloud sync failed: ${error.message}`);console.error('Dagari cloud sync failed',error)}finally{cloudPendingWrites--;cloudWriterRunning=false;if(latestCloudSnapshot&&cloudReady)flushCloudWrites()}}
async function refreshCloudState(){if(!cloudReady||cloudPendingWrites)return;try{const latest=await fetchCloudState();if(Number(latest.revision)>cloudRevision){cloudRevision=Number(latest.revision);setCloudState(latest.state);document.getElementById('networkBadge').textContent='Cloud updated'}}catch(error){if(await handleRevokedMembership(error))return;document.getElementById('networkBadge').textContent='Cloud offline';if(!cloudErrorNotified){toast(`Could not refresh shared records: ${error.message}`);cloudErrorNotified=true}}}
function startCloudPolling(){if(cloudPollTimer)clearInterval(cloudPollTimer);cloudPollTimer=setInterval(refreshCloudState,5000)}
function escapeHtml(value){return String(value??'').replace(/[&<>'"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;',"'":'&#39;','"':'&quot;'}[c]))}
function logActivity(action,details='',type='activity',record=null){const timestamp=new Date().toISOString();const event={id:uid('ACT'),action,details,type,user:currentRole()==='staff'?'Shop staff':'Administrator',date:timestamp,day:today(),business:{...db.settings},record:record?structuredClone(record):null};db.activityLog.unshift(event);db.activityLog=db.activityLog.slice(0,100);if(!Array.isArray(db.dailyArchive[event.day]))db.dailyArchive[event.day]=[];db.dailyArchive[event.day].unshift(event);localStorage.setItem(DB_KEY,JSON.stringify(db));renderActivity();renderDailyArchive()}
function renderActivity(){const el=document.getElementById('activityLog');if(!el)return;const events=db.activityLog.filter(event=>!isLoginActivity(event));el.innerHTML=events.length?events.slice(0,25).map(a=>`<div class="mini-row activity-row"><div><strong>${escapeHtml(a.action)}</strong>${a.details?`<br><small>${escapeHtml(a.details)}</small>`:''}</div><small>${escapeHtml(new Date(a.date).toLocaleString())}</small></div>`).join(''):'<div class="empty">No administrator activity recorded.</div>'}
function formatArchiveTime(value){return new Intl.DateTimeFormat('en-NG',{dateStyle:'medium',timeStyle:'short',timeZone:'Africa/Lagos'}).format(new Date(value))}
function archiveRecordSummary(event){const record=event.record;if(!record)return '';if(event.type==='sale')return `Customer: ${record.customerName}; items: ${(record.items||[]).map(item=>`${item.name} × ${item.quantity}`).join(', ')}; total: ${money(record.total)}; paid: ${money(record.paid)}`;if(event.type==='product-added')return `${record.name} (${record.code}); ${record.category}; opening stock: ${record.stock}; cost: ${money(record.cost)}; price: ${money(record.price)}`;if(event.type==='product-updated')return `${record.name} (${record.code}); stock: ${record.stock}; cost: ${money(record.cost)}; price: ${money(record.price)}`;return ''}
function renderDailyArchive(){const dateInput=document.getElementById('dailyArchiveDate');const rows=document.getElementById('dailyArchiveRows');if(!dateInput||!rows||!isAdmin())return;const date=dateInput.value||today();const events=(Array.isArray(db.dailyArchive[date])?db.dailyArchive[date]:[]).filter(event=>!isLoginActivity(event));rows.innerHTML=events.length?events.map(event=>`<tr><td>${escapeHtml(formatArchiveTime(event.date))}</td><td>${escapeHtml(event.action)}</td><td>${escapeHtml(event.user)}</td><td>${escapeHtml(event.details)}${archiveRecordSummary(event)?`<br><small>${escapeHtml(archiveRecordSummary(event))}</small>`:''}</td></tr>`).join(''):'<tr><td colspan="4" class="empty">No archived activities for this day.</td></tr>';document.getElementById('dailyArchiveCount').textContent=`${events.length} ${events.length===1?'activity':'activities'} recorded`;}
function exportDailyArchive(){if(!requireAdmin())return;if(!window.XLSX){console.error('Excel export library is unavailable');toast('Excel export is unavailable. Check your internet connection and try again.');return}const date=document.getElementById('dailyArchiveDate').value||today();const events=(Array.isArray(db.dailyArchive[date])?db.dailyArchive[date]:[]).filter(event=>!isLoginActivity(event));if(!events.length){toast('There are no archived activities for this day');return}const eventRows=events.map(event=>[formatArchiveTime(event.date),event.action||'',event.user||'',event.details||'',archiveRecordSummary(event),event.record?JSON.stringify(event.record):'']);const activitySheet=XLSX.utils.aoa_to_sheet([['Business',db.settings.name],['Record date',date],[],['Date and time','Activity','Recorded by','Details','Record summary','Record data'],...eventRows]);activitySheet['!cols']=[{wch:24},{wch:28},{wch:20},{wch:40},{wch:50},{wch:60}];const settingsSheet=XLSX.utils.aoa_to_sheet([['Business setting','Value'],...Object.entries(db.settings)]);settingsSheet['!cols']=[{wch:24},{wch:60}];const workbook=XLSX.utils.book_new();XLSX.utils.book_append_sheet(workbook,activitySheet,'Daily records');XLSX.utils.book_append_sheet(workbook,settingsSheet,'Business settings');XLSX.writeFile(workbook,`dagari-business-records-${date}.xlsx`,{compression:true})}
function currentRole(){return sessionStorage.getItem('dagariRole')||''}
function isAdmin(){return currentRole()==='admin'}
function requireAdmin(){if(isAdmin())return true;toast('Administrator access is required');return false}
function applyRole(){const role=currentRole();const staffViews=new Set(['shop','pos','inventory','sales','customers','orders']);document.querySelectorAll('.nav-item').forEach(button=>{button.hidden=role==='staff'&&!staffViews.has(button.dataset.view)});document.querySelectorAll('[data-admin-only]').forEach(element=>{element.hidden=role!=='admin'});const staff=role==='staff';document.querySelector('.user-chip strong').textContent=staff?'Shop staff':'Administrator';document.querySelector('.user-chip small').textContent=staff?'Sales access':'Super Administrator';document.querySelector('.avatar').textContent=staff?'ST':'AD';if(staff){document.querySelectorAll('.view').forEach(view=>view.classList.toggle('active',view.id==='pos'));document.querySelectorAll('.nav-item').forEach(button=>button.classList.toggle('active',button.dataset.view==='pos'));document.getElementById('pageTitle').textContent='Point of Sale'}renderProducts();updateCartTotals();if(role==='admin')refreshStaffAccounts()}
async function finishCloudLogin(){const result=await fetchCloudState();const role=result.role;if(!['admin','staff'].includes(role))throw new Error('This account has no Dagari administrator or staff role');if(!result.initialized){if(role!=='admin')throw new Error('The administrator must sign in first to initialize the shared workspace');db=normalizeState(legacyDb||emptyDb);const{data,error}=await supabaseClient.rpc('dagari_save_state',{p_state:cloudSnapshot(db),p_expected_revision:0});if(error)throw error;cloudRevision=Number(data.revision)||1;localStorage.setItem(DB_KEY,JSON.stringify(db))}else{cloudRevision=Number(result.revision)||0;let state=normalizeState(result.state);if(role==='staff'&&legacyDb){const migrated=mergeLegacyStaffRecords(state,legacyDb);if(migrated.count){const{data,error}=await supabaseClient.rpc('dagari_save_state',{p_state:cloudSnapshot(migrated.state),p_expected_revision:cloudRevision});if(error)throw error;cloudRevision=Number(data.revision)||cloudRevision+1;state=migrated.state}}db=normalizeState(state);localStorage.setItem(DB_KEY,JSON.stringify(db))}sessionStorage.setItem('dagariRole',role);cloudReady=true;populateSettingsFields();renderAll();document.getElementById('adminLogin').classList.add('hidden');document.getElementById('loginError').textContent='';applyRole();document.getElementById('networkBadge').textContent='Cloud synced';startCloudPolling()}
async function staffManagementRequest(action,payload={}){if(!isAdmin()||!supabaseClient)throw new Error('Administrator access is required');const{data,error}=await supabaseClient.auth.getSession();if(error)throw error;if(!data.session)throw new Error('Your sign-in session has expired. Sign in again.');const response=await fetch('/api/staff',{method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${data.session.access_token}`},body:JSON.stringify({action,...payload})});let result={};try{result=await response.json()}catch(parseError){throw new Error('The staff-management service returned an invalid response')}if(!response.ok)throw new Error(result.error||`Staff-management request failed (${response.status})`);return result}
function renderStaffAccounts(staff){const rows=document.getElementById('staffRows');if(!rows)return;rows.innerHTML=staff.length?staff.map(person=>`<tr><td>${escapeHtml(person.email||'Email unavailable')}</td><td><span class="pill green">Staff</span></td><td><button class="action-btn danger staff-revoke" data-revoke-staff="${escapeHtml(person.id)}">Revoke access</button></td></tr>`).join(''):'<tr><td colspan="3" class="empty">No staff accounts have been invited.</td></tr>'}
async function refreshStaffAccounts(showLoading=true){if(!isAdmin())return false;const status=document.getElementById('staffStatus');if(showLoading){status.textContent='Loading staff accounts…';status.classList.remove('error')}try{const result=await staffManagementRequest('list');renderStaffAccounts(result.staff||[]);if(showLoading)status.textContent='';return true}catch(problem){status.textContent=`Could not load staff accounts: ${problem.message}`;status.classList.add('error');console.error('Could not load Dagari staff accounts',problem);return false}}
function setupStaffManagement(){const form=document.getElementById('staffInviteForm');const rows=document.getElementById('staffRows');const status=document.getElementById('staffStatus');if(!form||!rows||!status)return;form.addEventListener('submit',async event=>{event.preventDefault();if(!requireAdmin())return;const email=document.getElementById('staffEmail').value.trim();const button=form.querySelector('button[type="submit"]');button.disabled=true;status.textContent='Sending invitation…';status.classList.remove('error');try{const result=await staffManagementRequest('invite',{email});form.reset();const refreshed=await refreshStaffAccounts(false);status.textContent=`${result.message||'Invitation sent to '+(result.email||email)+'.'}${refreshed?'':' Staff list could not be refreshed.'}`;status.classList.toggle('error',!refreshed)}catch(problem){status.textContent=`Could not invite staff: ${problem.message}`;status.classList.add('error');console.error('Could not invite Dagari staff account',problem)}finally{button.disabled=false}});rows.addEventListener('click',async event=>{const button=event.target.closest('[data-revoke-staff]');if(!button||!requireAdmin())return;const userId=button.dataset.revokeStaff;const email=button.closest('tr').cells[0].textContent;if(!confirm(`Revoke Dagari access for ${email}? Their Supabase account will not be deleted.`))return;button.disabled=true;status.textContent=`Revoking access for ${email}…`;status.classList.remove('error');try{await staffManagementRequest('remove',{userId});const refreshed=await refreshStaffAccounts(false);status.textContent=`Dagari access revoked for ${email}.${refreshed?'':' Staff list could not be refreshed.'}`;status.classList.toggle('error',!refreshed)}catch(problem){status.textContent=`Could not revoke staff access: ${problem.message}`;status.classList.add('error');button.disabled=false;console.error('Could not revoke Dagari staff access',problem)}})}
function setupAdministratorAuth(){
 const login=document.getElementById('adminLogin');
 const form=document.getElementById('loginForm');
 const error=document.getElementById('loginError');
 const success=document.getElementById('loginSuccess');
 const resetForm=document.getElementById('resetPasswordForm');
 const resetError=document.getElementById('resetPasswordError');
 const accessNotice=sessionStorage.getItem('dagariAccessNotice');
 if(accessNotice){error.textContent=accessNotice;sessionStorage.removeItem('dagariAccessNotice')}
 const recoveryHash=new URLSearchParams(window.location.hash.slice(1));
 let recoveryMode=recoveryHash.get('type')==='recovery';
 sessionStorage.removeItem('dagariRole');
 try{
  const config=window.DAGARI_SUPABASE_CONFIG;
  if(!window.supabase||!window.supabase.createClient||!config||!config.url||!config.anonKey)throw new Error('Supabase connection settings are missing');
  supabaseClient=window.supabase.createClient(config.url,config.anonKey);
 }catch(problem){error.textContent=problem.message;return}
 const showRecoveryForm=()=>{
  recoveryMode=true;
  form.hidden=true;
  resetForm.hidden=false;
  document.getElementById('resetPasswordMessage').textContent='Enter a new password for your account.';
  resetError.textContent='';
 };
 if(recoveryMode)showRecoveryForm();
 supabaseClient.auth.onAuthStateChange(event=>{
  if(event==='PASSWORD_RECOVERY')showRecoveryForm();
 });
 form.addEventListener('submit',async event=>{
  event.preventDefault();
  error.textContent='';
  success.hidden=true;
  const email=document.getElementById('loginEmail').value.trim();
  const password=document.getElementById('loginPassword').value;
  try{
   const{error:authError}=await supabaseClient.auth.signInWithPassword({email,password});
   if(authError)throw authError;
   await finishCloudLogin();
  }catch(problem){
   await supabaseClient.auth.signOut();
   sessionStorage.removeItem('dagariRole');
   error.textContent=problem.message;
  }
 });
 document.getElementById('forgotPasswordButton').addEventListener('click',async()=>{
  error.textContent='';
  success.hidden=true;
  const email=document.getElementById('loginEmail').value.trim();
  if(!email){error.textContent='Enter your account email first.';return}
  if(!['http:','https:'].includes(window.location.protocol)){error.textContent='Password reset requires the hosted app link. Open the published website and request a new recovery email there.';return}
  try{
   const redirectTo=`${window.location.origin}${window.location.pathname}`;
   const{error:resetRequestError}=await supabaseClient.auth.resetPasswordForEmail(email,{redirectTo});
   if(resetRequestError)throw resetRequestError;
   success.textContent='If that account exists, a password-reset link has been sent to its email.';
   success.hidden=false;
  }catch(problem){error.textContent=`Could not send the reset email: ${problem.message}`}
 });
 resetForm.addEventListener('submit',async event=>{
  event.preventDefault();
  resetError.textContent='';
  const password=document.getElementById('newPassword').value;
  const confirmation=document.getElementById('confirmNewPassword').value;
  if(password!==confirmation){resetError.textContent='The passwords do not match.';return}
  try{
   const{error:updateError}=await supabaseClient.auth.updateUser({password});
   if(updateError)throw updateError;
   const{error:logoutError}=await supabaseClient.auth.signOut();
   if(logoutError)throw new Error(`Password updated, but sign-out failed: ${logoutError.message}`);
   recoveryMode=false;
   resetForm.hidden=true;
   form.hidden=false;
   document.getElementById('newPassword').value='';
   document.getElementById('confirmNewPassword').value='';
   error.textContent='';
   success.textContent='Password updated. Sign in with your new password.';
   success.hidden=false;
   window.history.replaceState(null,'',`${window.location.pathname}${window.location.search}`);
  }catch(problem){resetError.textContent=problem.message}
 });
 document.getElementById('logoutButton').addEventListener('click',async()=>{
  cloudReady=false;
  if(cloudPollTimer)clearInterval(cloudPollTimer);
  try{
   const{error:logoutError}=await supabaseClient.auth.signOut();
   if(logoutError)throw logoutError;
   sessionStorage.removeItem('dagariRole');
   window.location.reload();
  }catch(problem){toast(`Sign-out failed: ${problem.message}`)}
 });
 supabaseClient.auth.getSession().then(async({data,error:sessionError})=>{
  if(sessionError){error.textContent=sessionError.message;return}
  if(recoveryMode)return;
  if(data.session){
   try{await finishCloudLogin()}
   catch(problem){
    await supabaseClient.auth.signOut();
    sessionStorage.removeItem('dagariRole');
    error.textContent=problem.message;
   }
  }
 }).catch(problem=>{error.textContent=`Could not check the sign-in session: ${problem.message}`});
}
function setupNavigation(){
 document.querySelectorAll('.nav-item').forEach(btn=>btn.addEventListener('click',()=>{
  document.querySelectorAll('.nav-item').forEach(x=>x.classList.remove('active'));btn.classList.add('active');
  document.querySelectorAll('.view').forEach(v=>v.classList.remove('active'));document.getElementById(btn.dataset.view).classList.add('active');
  document.getElementById('pageTitle').textContent=btn.textContent.replace(/^[^ ]+\s/,'');document.getElementById('sidebar').classList.remove('open');
 }));
 document.getElementById('mobileMenu').addEventListener('click',()=>{document.getElementById('sidebar').classList.toggle('open');document.getElementById('sidebarOverlay').classList.toggle('open')});
 document.getElementById('sidebarOverlay').addEventListener('click',()=>{document.getElementById('sidebar').classList.remove('open');document.getElementById('sidebarOverlay').classList.remove('open')});
}
function setupModals(){
 document.querySelectorAll('[data-open]').forEach(btn=>btn.addEventListener('click',()=>{if(btn.hasAttribute('data-admin-only')&&!requireAdmin())return;const modal=document.getElementById(btn.dataset.open);if(btn.dataset.open==='productModal'){const form=document.getElementById('productForm');form.reset();form.elements.id.value='';document.getElementById('productModalTitle').textContent='Add product'}modal.classList.add('open')}));
 document.querySelectorAll('[data-close]').forEach(btn=>btn.addEventListener('click',()=>btn.closest('.modal-backdrop').classList.remove('open')));
 document.querySelectorAll('.modal-backdrop').forEach(back=>back.addEventListener('click',e=>{if(e.target===back)back.classList.remove('open')}));
 const categorySelect=document.querySelector('#productForm [name="category"]');categorySelect.innerHTML=categories.map(category=>`<option>${escapeHtml(category[0])}</option>`).join('');
}

function renderCategories(){
 document.getElementById('categoryCards').innerHTML=categories.map(([name,icon])=>`<div class="category-card"><div class="category-icon">${icon}</div><strong>${escapeHtml(name)}</strong><small>${db.products.filter(p=>p.category===name).length} products</small></div>`).join('');
}
function renderProducts(){
 const query=(document.getElementById('productSearch')?.value||'').toLowerCase();
 const products=db.products.filter(p=>!query||`${p.name} ${p.code} ${p.category}`.toLowerCase().includes(query));
 document.getElementById('productCards').innerHTML=products.length?products.map(p=>`<article class="product-card"><div class="product-image">${categories.find(c=>c[0]===p.category)?.[1]||'■'}</div><div class="product-info"><h3>${escapeHtml(p.name)}</h3><p>${escapeHtml(p.code)} · ${escapeHtml(p.category)}</p><p class="price">${money(p.price)}</p><p>${Number(p.stock)} in stock</p>${isAdmin()?`<div class="product-card-actions"><button class="edit-product" data-edit-product="${p.id}">Edit / price</button><button class="delete-product" data-delete-product="${p.id}">Delete</button></div>`:''}</div></article>`).join(''):'<div class="panel empty">No products recorded yet.</div>'; 
 document.querySelectorAll('[data-edit-product]').forEach(button=>button.addEventListener('click',()=>openProductEditor(button.dataset.editProduct)));
 document.querySelectorAll('[data-delete-product]').forEach(button=>button.addEventListener('click',()=>deleteProduct(button.dataset.deleteProduct)));
}
function openProductEditor(id){if(!requireAdmin())return;const p=db.products.find(x=>x.id===id);if(!p)return;const form=document.getElementById('productForm');form.elements.id.value=p.id;form.elements.name.value=p.name;form.elements.code.value=p.code;form.elements.category.value=p.category;form.elements.unit.value=p.unit;form.elements.cost.value=p.cost;form.elements.price.value=p.price;form.elements.stock.value=p.stock;form.elements.minimum.value=p.minimum;form.elements.description.value=p.description||'';document.getElementById('productModalTitle').textContent='Edit product / price';document.getElementById('productModal').classList.add('open')}
function deleteProduct(id){if(!requireAdmin())return;const p=db.products.find(x=>x.id===id);if(!p)return;if(!confirm(`Delete ${p.name}? This cannot be undone in local data.`))return;db.products=db.products.filter(x=>x.id!==id);logActivity('Product deleted',`${p.name} (${p.code})`,'product-deleted',p);save();toast('Product deleted')}
function renderInventory(){
 const query=(document.getElementById('inventorySearch')?.value||'').toLowerCase();
 const products=db.products.filter(p=>!query||`${p.name} ${p.code}`.toLowerCase().includes(query));
 document.getElementById('inventoryRows').innerHTML=products.length?products.map(p=>{const status=p.stock<=0?'Out of stock':p.stock<=p.minimum?'Low stock':'In stock';const cls=p.stock<=p.minimum?'pill orange':'pill green';return `<tr><td><strong>${escapeHtml(p.name)}</strong><br><small>${escapeHtml(p.code)}</small></td><td>${escapeHtml(p.unit)}</td><td>${p.stock}</td><td>${p.minimum}</td><td><span class="${cls}">${status}</span></td><td>${money(p.cost*p.stock)}</td></tr>`}).join(''):'<tr><td colspan="6" class="empty">No inventory records.</td></tr>';
 const select=document.getElementById('stockProduct');select.innerHTML=db.products.map(p=>`<option value="${p.id}">${escapeHtml(p.name)}</option>`).join('');
}
function renderCustomers(){
 const rows=db.customers.map(c=>`<tr><td><strong>${escapeHtml(c.name)}</strong></td><td>${escapeHtml(c.type)}</td><td>${escapeHtml(c.phone||'-')}</td><td>${escapeHtml(c.address||'-')}</td><td>${money(c.balance||0)}</td><td><span class="pill ${c.smsOptIn?'green':'orange'}">${c.smsOptIn?'Opted in':'Not opted in'}</span>${isAdmin()?`<br><button class="action-btn" data-sms-consent="${escapeHtml(c.id)}" data-sms-opt-in="${c.smsOptIn?'false':'true'}">${c.smsOptIn?'Remove permission':'Mark permission'}</button>`:''}</td></tr>`).join('');
 document.getElementById('customerRows').innerHTML=rows||'<tr><td colspan="6" class="empty">No customers recorded.</td></tr>';
 document.querySelectorAll('[data-sms-consent]').forEach(button=>button.addEventListener('click',()=>setCustomerSmsConsent(button.dataset.smsConsent,button.dataset.smsOptIn==='true')));
 const select=document.getElementById('cartCustomer');
}
function setCustomerSmsConsent(customerId,optedIn){
 if(!requireAdmin())return;
 const customer=db.customers.find(item=>item.id===customerId);
 if(!customer)return;
 if(optedIn&&!confirm(`Confirm that ${customer.name} clearly agreed to receive monthly SMS greetings?`))return;
 customer.smsOptIn=optedIn;
 customer.smsConsentAt=optedIn?new Date().toISOString():null;
 logActivity(optedIn?'Customer agreed to SMS greetings':'Customer SMS permission removed',customer.name,'customer-sms-consent',customer);
 save();
}
function renderSuppliers(){document.getElementById('supplierRows').innerHTML=db.suppliers.map(s=>`<tr><td><strong>${escapeHtml(s.name)}</strong></td><td>${escapeHtml(s.phone||'-')}</td><td>${escapeHtml(s.address||'-')}</td><td>${money(s.balance||0)}</td></tr>`).join('')||'<tr><td colspan="4" class="empty">No suppliers recorded.</td></tr>'}
function renderExpenses(){document.getElementById('expenseRows').innerHTML=db.expenses.map(e=>`<tr><td>${escapeHtml(e.date)}</td><td>${escapeHtml(e.description)}</td><td>${escapeHtml(e.category)}</td><td>${escapeHtml(e.method)}</td><td><strong>${money(e.amount)}</strong></td></tr>`).join('')||'<tr><td colspan="5" class="empty">No expenses recorded.</td></tr>'}
function renderOrders(){document.getElementById('orderRows').innerHTML=db.orders.map(o=>`<tr><td>${escapeHtml(o.id)}</td><td>${escapeHtml(o.customer)}</td><td>${escapeHtml(o.date)}</td><td>${escapeHtml(o.fulfilment)}</td><td><span class="pill orange">${escapeHtml(o.status)}</span></td></tr>`).join('')||'<tr><td colspan="5" class="empty">No orders recorded.</td></tr>'}
function renderSales(){document.getElementById('salesRows').innerHTML=db.sales.map(s=>`<tr><td><strong>${escapeHtml(s.id)}</strong></td><td>${escapeHtml(s.date)}</td><td>${escapeHtml(s.customerName)}</td><td><strong>${money(s.total)}</strong></td><td><span class="pill green">${money(s.paid)} paid</span></td><td><button class="action-btn" data-receipt="${s.id}">Receipt</button></td></tr>`).join('')||'<tr><td colspan="6" class="empty">No sales recorded.</td></tr>';document.querySelectorAll('[data-receipt]').forEach(b=>b.addEventListener('click',()=>printReceipt(b.dataset.receipt)))}

function renderStats(){
 const gross=db.sales.reduce((n,s)=>n+Number(s.total),0);const todaySales=db.sales.filter(s=>s.date===today()).reduce((n,s)=>n+Number(s.total),0);const inventoryValue=db.products.reduce((n,p)=>n+Number(p.stock)*Number(p.cost),0);const customerDebt=db.customers.reduce((n,c)=>n+Number(c.balance||0),0);const low=db.products.filter(p=>p.stock<=p.minimum).length;const expenses=db.expenses.reduce((n,e)=>n+Number(e.amount),0);const supplierDebt=db.suppliers.reduce((n,s)=>n+Number(s.balance||0),0);
 const set=(key,value)=>document.querySelectorAll(`[data-stat="${key}"]`).forEach(el=>el.textContent=value);
 set('todaySales',money(todaySales));set('inventoryValue',money(inventoryValue));set('customerDebt',money(customerDebt));set('lowStock',low);set('lowStockBadge',low+' items');set('pendingOrders',db.orders.filter(o=>!['Delivered','Cancelled'].includes(o.status)).length);set('expenseCount',db.expenses.length);set('grossSales',money(gross));set('expenses',money(expenses));set('receivables',money(customerDebt));set('supplierDebt',money(supplierDebt));
 const chart=document.getElementById('salesChart');const end=new Date();const values=[];for(let i=6;i>=0;i--){const d=new Date(end);d.setDate(end.getDate()-i);const date=lagosDateKey(d);values.push({date,label:new Intl.DateTimeFormat('en-NG',{weekday:'short',timeZone:'Africa/Lagos'}).format(d),total:db.sales.filter(s=>s.date===date).reduce((n,s)=>n+Number(s.total||0),0)})}
 const max=Math.max(...values.map(v=>v.total),1);chart.innerHTML=values.map(v=>`<div class="bar" style="height:${Math.max(4,Math.round(v.total/max*100))}%" title="${money(v.total)}"><span>${escapeHtml(v.label)}</span></div>`).join('');
}

function renderPos(){
 const query=(document.getElementById('posSearch')?.value||'').toLowerCase();
 const products=db.products.filter(p=>p.stock>0&&!query||p.stock>0&&`${p.name} ${p.code}`.toLowerCase().includes(query));
 document.getElementById('posProducts').innerHTML=products.length?products.map(p=>`<div class="pos-card"><strong>${escapeHtml(p.name)}</strong><small>${p.stock} ${escapeHtml(p.unit)} · ${money(p.price)}</small><button class="secondary" data-add="${p.id}">Add</button></div>`).join(''):'<div class="panel empty">No available products.</div>'; 
 document.querySelectorAll('[data-add]').forEach(btn=>btn.addEventListener('click',()=>addToCart(btn.dataset.add)));renderCart();
}
function addToCart(id){const p=db.products.find(x=>x.id===id);if(!p||p.stock<=0){toast('This product is out of stock');return}const line=cart.find(x=>x.id===id);if(line){if(line.quantity<p.stock)line.quantity++;else toast('Quantity cannot exceed available stock')}else cart.push({id,picture:p.name,quantity:1,price:Number(p.price)});renderCart()}
function renderCart(){
 document.getElementById('cartRows').innerHTML=cart.length?cart.map((line,i)=>{const p=db.products.find(x=>x.id===line.id);return `<div class="cart-row"><span>${escapeHtml(p?.name||line.picture)}</span><input type="number" min="1" max="${p?.stock||1}" value="${line.quantity}" data-cart-qty="${i}"><button class="action-btn danger" data-cart-remove="${i}">×</button></div>`}).join(''):'<div class="empty">Cart is empty</div>';
 document.querySelectorAll('[data-cart-qty]').forEach(input=>input.addEventListener('change',()=>{const i=Number(input.dataset.cartQty);const p=db.products.find(x=>x.id===cart[i].id);const qty=Math.max(1,Math.min(Number(input.value)||1,p.stock));cart[i].quantity=qty;renderCart()}));
 document.querySelectorAll('[data-cart-remove]').forEach(btn=>btn.addEventListener('click',()=>{cart.splice(Number(btn.dataset.cartRemove),1);renderCart()}));updateCartTotals();
}
function updateCartTotals(){const subtotal=cart.reduce((n,x)=>n+Number(x.price)*Number(x.quantity),0);const discount=isAdmin()?Math.max(0,Number(document.getElementById('cartDiscount').value)||0):0;document.getElementById('cartSubtotal').textContent=money(subtotal);document.getElementById('cartTotal').textContent=money(Math.max(0,subtotal-discount))}

function completeSale(){
 if(!['admin','staff'].includes(currentRole())){toast('Please sign in first');return}
 if(!cart.length){toast('Add at least one product');return}
 for(const line of cart){const p=db.products.find(x=>x.id===line.id);if(!p||p.stock<line.quantity){toast('Stock changed. Please review the sale.');return}}
 const subtotal=cart.reduce((n,x)=>n+Number(x.price)*Number(x.quantity),0);const discount=isAdmin()?Math.max(0,Number(document.getElementById('cartDiscount').value)||0):0;const total=Math.max(0,subtotal-discount);const customerId=document.getElementById('cartCustomer').value;let customerName='Walk-in customer';if(customerId!=='walk-in'){const c=db.customers.find(x=>x.id===customerId);customerName=c?.name||customerName}
 const timestamp=new Date().toISOString();const id=uid('SALE');const sale={id,date:today(),createdAt:timestamp,customerId,customerName,subtotal,discount,total,paid:total,items:cart.map(x=>({...x,name:db.products.find(p=>p.id===x.id)?.name||'Product'}))};
 cart.forEach(line=>{const p=db.products.find(x=>x.id===line.id);p.stock-=line.quantity;db.stockMovements.push({id:uid('MOV'),productId:p.id,productName:p.name,quantity:-line.quantity,type:'sold',date:timestamp,reference:id,responsible:currentRole()==='staff'?'Shop staff':'Administrator',reason:'POS sale'})});
 db.sales.push(sale);db.payments.push({id:uid('PAY'),saleId:id,amount:total,method:'Cash / recorded sale',date:timestamp});logActivity('Sale recorded',`${id}: ${money(total)} by ${currentRole()==='staff'?'Shop staff':'Administrator'}`,'sale',sale);cart=[];document.getElementById('cartDiscount').value=0;save();renderCart();toast('Sale recorded: '+id);
}

function printReceipt(saleId){const s=db.sales.find(x=>x.id===saleId);if(!s)return;const w=window.open('','_blank','width=420,height=650');const rows=s.items.map(i=>`<tr><td>${escapeHtml(i.name)} × ${i.quantity}</td><td>${money(i.price*i.quantity)}</td></tr>`).join('');w.document.write(`<!doctype html><html><head><title>Receipt ${escapeHtml(s.id)}</title><style>body{font-family:Arial;padding:28px;color:#10233f}.brand{text-align:center;border-bottom:2px solid #10233f;padding-bottom:12px}table{width:100%;border-collapse:collapse}td{padding:8px 0;border-bottom:1px solid #ddd}.total{text-align:right;font-size:18px;font-weight:bold;margin-top:16px}@media print{button{display:none}}</style></head><body><button onclick="window.print()">Print receipt</button><div class="brand"><h2>DAGARI BUILDING MATERIALS</h2><small>Opposite GMSS, Dengi, Kanam LGA, Nigeria<br>09135697844 · abdulmalikdagari49@gmail.com</small></div><p><strong>${escapeHtml(s.id)}</strong><br>${escapeHtml(s.date)}<br>${escapeHtml(s.customerName)}</p><table>${rows}</table><p class="total">Total: ${money(s.total)}</p><p>Paid: ${money(s.paid)}</p></body></html>`);w.document.close()}

function setupForms(){
 document.getElementById('productForm').addEventListener('submit',e=>{e.preventDefault();if(!requireAdmin())return;const f=new FormData(e.currentTarget);const id=f.get('id');const timestamp=new Date().toISOString();const p={id:id||uid('PRD'),name:f.get('name').trim(),code:f.get('code').trim(),category:f.get('category'),unit:f.get('unit'),cost:Number(f.get('cost')),price:Number(f.get('price')),stock:Number(f.get('stock')),minimum:Number(f.get('minimum')),description:f.get('description')};if(id){const old=db.products.find(x=>x.id===id);if(!old)return;const oldPrice=Number(old.price);p.createdAt=old.createdAt||timestamp;p.updatedAt=timestamp;Object.assign(old,p);if(oldPrice!==p.price)logActivity('Selling price changed',`${p.name}: ${money(oldPrice)} -> ${money(p.price)}`,'product-updated',old);else logActivity('Product updated',p.name,'product-updated',old);toast('Product updated')}else{p.createdAt=timestamp;p.updatedAt=timestamp;db.products.push(p);db.stockMovements.push({id:uid('MOV'),productId:p.id,productName:p.name,quantity:p.stock,type:'opening',date:timestamp,reference:'Opening stock',responsible:'Administrator',reason:'Initial stock record'});logActivity('Product added',`${p.name}: ${money(p.price)}`,'product-added',p);toast('Product saved')}e.currentTarget.reset();e.currentTarget.elements.id.value='';document.getElementById('productModalTitle').textContent='Add product';closeModal(e);save()});
 document.getElementById('customerForm').addEventListener('submit',e=>{e.preventDefault();const f=new FormData(e.currentTarget);const createdAt=new Date().toISOString();const smsOptIn=f.get('smsOptIn')==='on';const customer={id:uid('CUS'),name:f.get('name').trim(),type:f.get('type'),phone:f.get('phone').trim(),address:f.get('address').trim(),balance:0,createdAt,smsOptIn,smsConsentAt:smsOptIn?createdAt:null};db.customers.push(customer);logActivity('Customer added',customer.name,'customer-added',customer);if(smsOptIn)logActivity('Customer agreed to SMS greetings',customer.name,'customer-sms-consent',customer);e.currentTarget.reset();closeModal(e);save();toast('Customer saved')});
 document.getElementById('supplierForm').addEventListener('submit',e=>{e.preventDefault();const f=new FormData(e.currentTarget);const supplier={id:uid('SUP'),name:f.get('name').trim(),phone:f.get('phone').trim(),address:f.get('address').trim(),balance:0,createdAt:new Date().toISOString()};db.suppliers.push(supplier);logActivity('Supplier added',supplier.name,'supplier-added',supplier);e.currentTarget.reset();closeModal(e);save();toast('Supplier saved')});
 document.getElementById('expenseForm').addEventListener('submit',e=>{e.preventDefault();const f=new FormData(e.currentTarget);const expense={id:uid('EXP'),description:f.get('description').trim(),category:f.get('category'),amount:Number(f.get('amount')),method:f.get('method'),date:today(),createdAt:new Date().toISOString()};db.expenses.push(expense);logActivity('Expense recorded',expense.description,'expense-recorded',expense);e.currentTarget.reset();closeModal(e);save();toast('Expense recorded')});
 document.getElementById('orderForm').addEventListener('submit',e=>{e.preventDefault();const f=new FormData(e.currentTarget);const order={id:uid('ORD'),customer:f.get('customer').trim(),fulfilment:f.get('fulfilment'),address:f.get('address').trim(),status:f.get('status'),date:today(),createdAt:new Date().toISOString()};db.orders.push(order);logActivity('Order added',order.customer,'order-added',order);e.currentTarget.reset();closeModal(e);save();toast('Order saved')});
 document.getElementById('stockForm').addEventListener('submit',e=>{e.preventDefault();if(!requireAdmin())return;const f=new FormData(e.currentTarget);const p=db.products.find(x=>x.id===f.get('product'));if(!p){toast('Select a valid product');return}const raw=Number(f.get('quantity'));const type=f.get('type');let qty=raw;if(type==='damaged')qty=-Math.abs(raw);else if(type==='received'||type==='returned')qty=Math.abs(raw);else qty=raw;if(!Number.isFinite(qty)||qty===0){toast('Enter a valid quantity change');return}if(p.stock+qty<0){toast('This movement would create negative stock');return}p.stock+=qty;const movement={id:uid('MOV'),productId:p.id,productName:p.name,quantity:qty,type,date:new Date().toISOString(),reference:uid('ADJ'),responsible:'Administrator',reason:f.get('reason')};db.stockMovements.push(movement);logActivity('Stock adjusted',`${p.name}: ${qty}`,'stock-adjusted',movement);e.currentTarget.reset();closeModal(e);save();toast('Stock movement recorded')});
 document.getElementById('completeSale').addEventListener('click',completeSale);document.getElementById('clearCart').addEventListener('click',()=>{cart=[];renderCart();toast('Sale cart cleared')});document.getElementById('cartDiscount').addEventListener('input',updateCartTotals);
}
function closeModal(e){e.currentTarget.closest('.modal-backdrop').classList.remove('open')}

function exportCsv(){const header=['Transaction','Date','Customer','Subtotal','Discount','Total','Paid'];const rows=db.sales.map(s=>[s.id,s.date,s.customerName,s.subtotal,s.discount,s.total,s.paid]);const csv=[header,...rows].map(r=>r.map(v=>`"${String(v??'').replace(/"/g,'""')}"`).join(',')).join('\n');const blob=new Blob([csv],{type:'text/csv'});const a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download='dagari-sales.csv';a.click();URL.revokeObjectURL(a.href)}
function exportBackup(){const blob=new Blob([JSON.stringify(db,null,2)],{type:'application/json'});const a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download='dagari-data-backup.json';a.click();URL.revokeObjectURL(a.href)}

function setupUtilities(){
 populateSettingsFields();
 document.getElementById('productSearch').addEventListener('input',()=>{renderProducts()});document.getElementById('inventorySearch').addEventListener('input',renderInventory);document.getElementById('posSearch').addEventListener('input',renderPos);
 document.getElementById('exportSales').addEventListener('click',exportCsv);document.getElementById('exportBackup').addEventListener('click',exportBackup);
 document.getElementById('dailyArchiveDate').value=today();document.getElementById('dailyArchiveDate').addEventListener('change',renderDailyArchive);document.getElementById('downloadDailyArchive').addEventListener('click',exportDailyArchive);
 document.getElementById('clearData').addEventListener('click',()=>{if(!requireAdmin())return;if(confirm('Clear all shared DAGARI business records from Supabase? This cannot be undone.')){db=structuredClone(emptyDb);save();toast('Shared business records cleared')}});
 document.getElementById('saveSettings').addEventListener('click',()=>{if(!requireAdmin())return;db.settings={...db.settings,name:document.getElementById('settingName').value,address:document.getElementById('settingAddress').value,phone:document.getElementById('settingPhone').value,email:document.getElementById('settingEmail').value,currency:document.getElementById('settingCurrency').value};logActivity('Business settings changed','Business information updated','business-settings',db.settings);save();toast('Business settings saved')});
 document.getElementById('saveSmsTemplates').addEventListener('click',()=>{if(!requireAdmin())return;const fields={newMonth:'smsTemplateNewMonth',newYear:'smsTemplateNewYear',eidFitr:'smsTemplateEidFitr',eidAdha:'smsTemplateEidAdha',independenceDay:'smsTemplateIndependenceDay',christmas:'smsTemplateChristmas'};db.settings.smsTemplates=Object.fromEntries(Object.entries(fields).map(([key,id])=>[key,document.getElementById(id).value.trim()]));logActivity('SMS greeting drafts saved','Draft message wording updated','sms-template-settings');save();toast('SMS greeting drafts saved; no messages were sent')});
}
function populateSettingsFields(){const fields={settingName:'name',settingAddress:'address',settingPhone:'phone',settingEmail:'email',settingCurrency:'currency'};for(const[id,key]of Object.entries(fields)){const input=document.getElementById(id);if(input)input.value=db.settings[key]||''}const templates={smsTemplateNewMonth:'newMonth',smsTemplateNewYear:'newYear',smsTemplateEidFitr:'eidFitr',smsTemplateEidAdha:'eidAdha',smsTemplateIndependenceDay:'independenceDay',smsTemplateChristmas:'christmas'};for(const[id,key]of Object.entries(templates)){const input=document.getElementById(id);if(input)input.value=db.settings.smsTemplates[key]||''}}
function renderAll(){renderCategories();renderProducts();renderInventory();renderCustomers();renderSuppliers();renderExpenses();renderOrders();renderSales();renderStats();renderPos();renderActivity();renderDailyArchive();}

setupNavigation();setupModals();setupForms();setupUtilities();setupStaffManagement();setupAdministratorAuth();renderAll();renderActivity();
if(navigator.serviceWorker)window.addEventListener('load',()=>navigator.serviceWorker.register('./service-worker.js').catch(()=>{}));
function updateNetwork(){const b=document.getElementById('networkBadge');if(!navigator.onLine){b.textContent='Offline';return}if(cloudReady&&cloudSyncFailed){b.textContent='Retrying sync';latestCloudSnapshot=structuredClone(db);flushCloudWrites();return}if(cloudReady)b.textContent='Cloud synced';else b.textContent=supabaseClient?'Waiting for sign-in':'Cloud not connected'}window.addEventListener('online',updateNetwork);window.addEventListener('offline',updateNetwork);updateNetwork();
