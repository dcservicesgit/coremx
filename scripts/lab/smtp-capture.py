#!/usr/bin/env python3
"""Loopback-only synthetic SMTP peer for the owned CoreMX acceptance VM."""
import hashlib,ipaddress,json,os,socketserver,ssl,threading,time,uuid
from pathlib import Path
ROOT=Path(os.environ.get('COREMX_CAPTURE_DIRECTORY','/var/lib/coremx-lab-capture'))
BIND=os.environ.get('COREMX_CAPTURE_BIND','127.0.0.1')
PORT=int(os.environ.get('COREMX_CAPTURE_PORT','2526'))
HOSTNAME=os.environ.get('COREMX_CAPTURE_HOSTNAME','capture.coremx.test')
TLS=None
if os.environ.get('COREMX_CAPTURE_CERTIFICATE'):
    TLS=ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    TLS.minimum_version=ssl.TLSVersion.TLSv1_2
    TLS.load_cert_chain(os.environ['COREMX_CAPTURE_CERTIFICATE'],os.environ['COREMX_CAPTURE_KEY'])
LIMIT=4*1024*1024
SLOTS=threading.BoundedSemaphore(8)
LOCK=threading.Lock()
class Handler(socketserver.StreamRequestHandler):
    def handle(self):
        if not SLOTS.acquire(blocking=False):
            self.wfile.write(b'421 capture fixture busy\r\n');return
        try:
            self.connection.settimeout(20)
            if os.environ.get('COREMX_CAPTURE_UNAVAILABLE')=='1':
                with LOCK:
                    with (ROOT/'unavailable.jsonl').open('a') as output:output.write(json.dumps({'at':time.time(),'peer':self.client_address[0]})+'\n')
                self.wfile.write(b'421 primary MX temporarily unavailable\r\n');return
            self.wfile.write(('220 '+HOSTNAME+' ESMTP fixture\r\n').encode())
            sender=None;recipients=[];encrypted=False;helo=None
            while line:=self.rfile.readline(65537):
                if len(line)>65536:break
                text=line.decode('ascii','replace').strip();verb=text.split(' ',1)[0].upper()
                if verb in ('EHLO','HELO'):
                    helo=text.split(' ',1)[-1]
                    self.wfile.write(('250-'+HOSTNAME+'\r\n').encode())
                    if TLS and not encrypted:self.wfile.write(b'250-STARTTLS\r\n')
                    self.wfile.write(b'250 SIZE 4194304\r\n')
                elif verb=='STARTTLS' and TLS and not encrypted:
                    self.wfile.write(b'220 start TLS\r\n');self.wfile.flush()
                    self.rfile.close();self.wfile.close()
                    self.connection=TLS.wrap_socket(self.connection,server_side=True)
                    self.rfile=self.connection.makefile('rb');self.wfile=self.connection.makefile('wb',buffering=0)
                    encrypted=True;sender=None;recipients=[];helo=None
                elif verb=='MAIL':
                    if TLS and not encrypted:self.wfile.write(b'530 TLS required\r\n');continue
                    sender=text;recipients=[];self.wfile.write(b'250 sender accepted\r\n')
                elif verb=='RCPT':
                    if 'TO:<reject@' in text:self.wfile.write(b'550 synthetic recipient rejected\r\n');continue
                    if 'TO:<defer@' in text:self.wfile.write(b'451 synthetic temporary refusal\r\n');continue
                    recipients.append(text);self.wfile.write(b'250 recipient accepted\r\n')
                elif verb=='DATA' and sender and recipients:
                    self.wfile.write(b'354 end with dot\r\n');parts=[];size=0
                    while True:
                        data=self.rfile.readline(65537)
                        if not data or len(data)>65536:raise ValueError('invalid DATA line')
                        if data==b'.\r\n':break
                        if data.startswith(b'..'):data=data[1:]
                        size+=len(data)
                        if size>LIMIT:raise ValueError('capture fixture size limit')
                        parts.append(data)
                    content=b''.join(parts);identifier=uuid.uuid4().hex
                    payload=ROOT/(identifier+'.eml')
                    with payload.open('xb') as output:
                        output.write(content);output.flush();os.fsync(output.fileno())
                    row={'id':identifier,'at':time.time(),'sender':sender,'recipients':recipients,'bytes':len(content),'sha256':hashlib.sha256(content).hexdigest(),'file':payload.name,'tls':encrypted,'helo':helo}
                    with LOCK:
                        with (ROOT/'receipts.jsonl').open('a') as output:
                            output.write(json.dumps(row)+'\n');output.flush();os.fsync(output.fileno())
                        directory=os.open(ROOT,os.O_RDONLY|os.O_DIRECTORY)
                        try:os.fsync(directory)
                        finally:os.close(directory)
                    self.wfile.write(b'250 capture receipt '+identifier.encode()+b'\r\n');sender=None;recipients=[]
                elif verb in ('RSET','NOOP'):sender=None;recipients=[];self.wfile.write(b'250 OK\r\n')
                elif verb=='QUIT':self.wfile.write(b'221 bye\r\n');break
                else:self.wfile.write(b'502 unsupported fixture command\r\n')
        finally:SLOTS.release()
class Server(socketserver.ThreadingTCPServer):
    allow_reuse_address=True
    daemon_threads=True
if __name__=='__main__':
    assert os.uname().nodename=='coremx-lab'
    assert ipaddress.ip_address(BIND).is_loopback and HOSTNAME.endswith('.coremx.test')
    assert ROOT in (Path('/var/lib/coremx-lab-capture'),Path('/var/lib/coremx-lab-domain-peer'))
    ROOT.mkdir(mode=0o700,exist_ok=True)
    with Server((BIND,PORT),Handler) as server:server.serve_forever()
