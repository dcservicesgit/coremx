#!/usr/bin/env python3
"""Loopback-only synthetic SMTP peer for the owned CoreMX acceptance VM."""
import hashlib,json,os,socketserver,threading,time,uuid
from pathlib import Path
ROOT=Path('/var/lib/coremx-lab-capture')
LIMIT=4*1024*1024
SLOTS=threading.BoundedSemaphore(8)
LOCK=threading.Lock()
class Handler(socketserver.StreamRequestHandler):
    def handle(self):
        if not SLOTS.acquire(blocking=False):
            self.wfile.write(b'421 capture fixture busy\r\n');return
        try:
            self.connection.settimeout(20)
            self.wfile.write(b'220 capture.coremx.test ESMTP fixture\r\n')
            sender=None;recipients=[]
            while line:=self.rfile.readline(65537):
                if len(line)>65536:break
                text=line.decode('ascii','replace').strip();verb=text.split(' ',1)[0].upper()
                if verb in ('EHLO','HELO'):
                    self.wfile.write(b'250-capture.coremx.test\r\n250 SIZE 4194304\r\n')
                elif verb=='MAIL':sender=text;recipients=[];self.wfile.write(b'250 sender accepted\r\n')
                elif verb=='RCPT':recipients.append(text);self.wfile.write(b'250 recipient accepted\r\n')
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
                    row={'id':identifier,'at':time.time(),'sender':sender,'recipients':recipients,'bytes':len(content),'sha256':hashlib.sha256(content).hexdigest(),'file':payload.name}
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
    ROOT.mkdir(mode=0o700,exist_ok=True)
    with Server(('127.0.0.1',2526),Handler) as server:server.serve_forever()
