export const transferKey='desktop.transfer.v1';
const defaults={files:2,connections:4,unlimited:false,rate:'10'};
export function validLimit(rate:unknown):rate is string {
  return typeof rate==='string' && /^(?:\d+|\d*\.\d{1,6})$/.test(rate)
    && Number(rate)>=0.1 && Number(rate)<=100;
}
export function loadTransfer():typeof defaults {
  try {
    const saved=JSON.parse(localStorage.getItem(transferKey)??'null');
    if(saved && Number.isInteger(saved.files) && saved.files>=1 && saved.files<=4
      && Number.isInteger(saved.connections) && saved.connections>=1 && saved.connections<=8
      && typeof saved.unlimited==='boolean' && validLimit(saved.rate)) {
      const {files,connections,unlimited,rate}=saved;
      return {files,connections,unlimited,rate};
    }
  } catch { /* Storage can be unavailable or corrupt. */ }
  return defaults;
}
export function byteLimit(unlimited:boolean,rate:string) {
  return unlimited ? 0 : validLimit(rate) ? Math.round(Number(rate)*1_000_000) : NaN;
}
// Start previews with the next queue's tuning, so starting a download does not
// require relaunching a compatible engine. Previews have their own byte budget.
export function previewTuning():[number,number] {
  const {connections,unlimited,rate}=loadTransfer();
  return [connections,byteLimit(unlimited,rate)];
}
