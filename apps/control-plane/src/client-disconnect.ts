export function clientDisconnectSignal(req:any,reply:any){
  const controller=new AbortController();
  const disconnected=()=>reply.raw.writableFinished!==true&&(reply.raw.destroyed===true||reply.raw.socket?.destroyed===true||req.raw.aborted===true&&req.raw.socket?.destroyed===true);
  const onAborted=()=>{if(disconnected())controller.abort();};
  const onClose=()=>{if(disconnected())controller.abort();};
  if(disconnected())controller.abort();
  else{req.raw.once('aborted',onAborted);reply.raw.once('close',onClose);}
  return {
    signal:controller.signal,
    dispose(){req.raw.off('aborted',onAborted);reply.raw.off('close',onClose);},
  };
}
