/** External classic script: no inline CSP exception, tag state captured before deferred activation. */
export const BEACON = String.raw`(()=>{
const d=document,n=navigator,path=location.pathname,
url='/api/analytics'+(d.currentScript.dataset.missing?'/404':'');
if(n.globalPrivacyControl||[n.doNotTrack,window.doNotTrack].some(v=>v=='1'||v=='yes')||new URLSearchParams(location.search).has('preview')||/^\/(admin|preview|posts|pages)(\/|$)/i.test(path))return;
window.journalStatisticsConsent?.(()=>{
 try{
  const q=new URLSearchParams(location.search);
  const referrer=d.referrer?new URL(d.referrer).hostname:null;
  n.sendBeacon(url,JSON.stringify({path,referrer,utm_source:q.get('utm_source'),utm_medium:q.get('utm_medium'),utm_campaign:q.get('utm_campaign')}));
 }catch{}
});
})();`;
