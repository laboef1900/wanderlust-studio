/** External classic script: no inline CSP exception, tag state captured before deferred activation. */
export const BEACON = String.raw`(()=>{
const d=document,n=navigator,q=new URLSearchParams(location.search),path=location.pathname,
url='/api/analytics'+(d.currentScript.dataset.missing?'/404':'');
if(n.globalPrivacyControl||[n.doNotTrack,window.doNotTrack].some(v=>v=='1'||v=='yes')||q.has('preview')||/^\/(admin|preview|posts|pages)(\/|$)/i.test(path))return;
function view(){
 if(d.prerendering||d.hidden)return;
 d.removeEventListener('visibilitychange',view);
 try{
  const referrer=d.referrer?new URL(d.referrer).hostname:null;
  n.sendBeacon(url,JSON.stringify({path,referrer,utm_source:q.get('utm_source'),utm_medium:q.get('utm_medium'),utm_campaign:q.get('utm_campaign')}));
 }catch{}
}
d.addEventListener('visibilitychange',view);
addEventListener('pageshow',e=>{if(e.persisted)view()});
view();
})();`;
