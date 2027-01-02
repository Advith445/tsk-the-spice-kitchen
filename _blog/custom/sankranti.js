
document.querySelector('#plan').onsubmit=function(event){
event.preventDefault();
let lines=['Hi TSK Kokapet, could I get a Sankranti 2027 catering quote?'];
this.querySelectorAll('input,select').forEach(e=>{if(e.value.trim())lines.push(e.parentElement.firstChild.textContent.replace(' (8 or more)','')+': '+e.value.trim())});
const link=document.createElement('a');
link.href='https://wa.me/919398693051?text='+encodeURIComponent(lines.join('\n'));
link.setAttribute('data-tsk-quote','');
link.target='_blank';
link.rel='noopener noreferrer';
link.hidden=true;
this.appendChild(link);
link.click();
link.remove();
};
