import os,sys,subprocess,tempfile
R=os.path.abspath(os.path.join(os.path.dirname(__file__),"..","..")); sys.path.insert(0,R); import amh_styles as A
ff=os.environ["AMH_FFMPEG"]; fonts=os.path.join(R,"tools","fonts"); t=tempfile.mkdtemp()
cues=[["ሰላም ውድ ጓደኞቼ ዛሬ",0.66+1.9*i,2.3+1.9*i] for i in range(5)]
out=[subprocess.run([ff,"-version"],capture_output=True,text=True).stdout[:60].strip()]
for st,codec,rate in (("probold","qtrle",30),("kgold","qtrle",24000/1001.0),("kglass","prores",25)):
    s=[]
    for parts in (1,1,3):
        o=os.path.join(t,"%s%d.mov"%(st,parts))
        r=A.render({"cues":cues,"style":st,"width":270,"height":480,"fps":rate,"tag":True,"codec":codec,"parts":parts,"out":o,"ffmpeg":ff,"fonts":fonts})
        m=subprocess.run([ff,"-v","error","-i",o,"-f","framemd5","-"],capture_output=True,text=True).stdout
        s.append([[x.strip() for x in l.split(",")] for l in m.splitlines() if l and l[0]!="#"]); s[-1].append([m.split("#dimensions")[0][-60:].replace("\n"," "),str(r["duration"])])
    a0,a,b=s
    d=[i for i,(x,y) in enumerate(zip(a[:-1],b[:-1])) if x[-1]!=y[-1]]; ti=[i for i,(x,y) in enumerate(zip(a[:-1],b[:-1])) if x[1:3]!=y[1:3]]; dd=[i for i,(x,y) in enumerate(zip(a0[:-1],a[:-1])) if x!=y]
    out.append("%s %s n=%d/%d same-twice-diff=%d pix-diff=%d %s time-diff=%d %s first=%s/%s tail=%s/%s head=%s/%s"%(st,codec,len(a),len(b),len(dd),len(d),d[:6],len(ti),ti[:4],a[0][:4],b[0][:4],a[-2][:4],b[-2][:4],a[-1],b[-1]))
print("\n".join(out))
for x in out: print("::notice title=probe::"+x.replace("%","%25"))
