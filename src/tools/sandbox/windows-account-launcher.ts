import { ACCOUNT_CONSOLE } from './windows-console.js';
// Code for the optional provisioned Windows backend. Only the outer supervisor
// can read the interactive user's DPAPI secret. The worker runs as icebox_*.
export const WINDOWS_ACCOUNT_LAUNCHER = String.raw`
    ${ACCOUNT_CONSOLE}
    [StructLayout(LayoutKind.Sequential)] struct SidAttr { public IntPtr sid; public uint flags; }
    [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern bool CreateProcessWithLogonW(string user,string domain,string password,uint flags,
        string image,StringBuilder cmd,uint creation,IntPtr env,string cwd,ref Startup start,out ProcessInfo info);
    [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern bool CreateProcessAsUserW(IntPtr token,string image,StringBuilder cmd,IntPtr pa,IntPtr ta,
        bool inherit,uint flags,IntPtr env,string cwd,ref Startup start,out ProcessInfo info);
    [DllImport("advapi32.dll", SetLastError=true)]
    static extern bool CreateRestrictedToken(IntPtr token,uint flags,uint disableCount,IntPtr disable,uint deleteCount,
        IntPtr delete,uint restrictCount,SidAttr[] restrict,out IntPtr restricted);

    static Startup StandardHandles(bool inherit) {
        var s = new Startup { size=Marshal.SizeOf(typeof(Startup))-IntPtr.Size,
            flags=STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW, show=SW_HIDE,
            stdin=GetStdHandle(-10), stdout=GetStdHandle(-11), stderr=GetStdHandle(-12) };
        if (inherit) foreach (var h in new [] {s.stdin,s.stdout,s.stderr})
            Check(SetHandleInformation(h,1,1),"inherit stdio");
        return s;
    }
    static int Supervise(ProcessInfo proc, Action<IntPtr> beforeResume) {
        IntPtr job=IntPtr.Zero;
        try {
            if (beforeResume!=null) {
                job=CreateJobObject(IntPtr.Zero,null);
                Check(job!=IntPtr.Zero,"create job");
                var limits=new byte[IntPtr.Size==8 ? 144 : 112];
                BitConverter.GetBytes(0x2008).CopyTo(limits,16);
                BitConverter.GetBytes(96).CopyTo(limits,IntPtr.Size==8 ? 40 : 28);
                Check(SetInformationJobObject(job,9,limits,limits.Length),"configure job");
                Check(AssignProcessToJobObject(job,proc.process),"attach offline job");
            }
            if (beforeResume!=null) beforeResume(proc.process);
            Console.CancelKeyPress += delegate(object sender, ConsoleCancelEventArgs e) {
                if (e.SpecialKey == ConsoleSpecialKey.ControlC) e.Cancel=true;
            };
            Check(ResumeThread(proc.thread)!=uint.MaxValue,"resume");
            Check(WaitForSingleObject(proc.process,uint.MaxValue)==0,"wait");
            int code;
            Check(GetExitCodeProcess(proc.process,out code),"exit status");
            return code;
        } finally {
            TerminateProcess(proc.process,125);
            if(job!=IntPtr.Zero) CloseHandle(job);
            CloseHandle(proc.thread); CloseHandle(proc.process);
        }
    }
    static void CheckOffline() {
        foreach (var address in new []{System.Net.IPAddress.Loopback,System.Net.IPAddress.IPv6Loopback}) {
            if (address.AddressFamily==System.Net.Sockets.AddressFamily.InterNetworkV6 && !System.Net.Sockets.Socket.OSSupportsIPv6) continue;
            using (var socket=new System.Net.Sockets.Socket(address.AddressFamily,
                    System.Net.Sockets.SocketType.Stream,System.Net.Sockets.ProtocolType.Tcp)) {
                try { socket.Connect(address,9); }
                catch (System.Net.Sockets.SocketException e) {
                    if (e.SocketErrorCode==System.Net.Sockets.SocketError.AccessDenied) continue;
                }
                throw new Exception("Offline network policy not active");
            }
        }
    }
    [DllImport("advapi32.dll",SetLastError=true)]
    static extern bool GetTokenInformation(IntPtr token,int kind,IntPtr data,int bytes,out int length);
    [DllImport("advapi32.dll",SetLastError=true)]
    static extern bool SetTokenInformation(IntPtr token,int kind,ref IntPtr data,int bytes);
    static SecurityIdentifier LogonId(IntPtr token) {
        int size;
        GetTokenInformation(token,28,IntPtr.Zero,0,out size);
        var groups=Marshal.AllocHGlobal(size);
        try {
            Check(GetTokenInformation(token,28,groups,size,out size),"logon id");
            return new SecurityIdentifier(Marshal.ReadIntPtr(groups,IntPtr.Size));
        } finally { Marshal.FreeHGlobal(groups); }
    }
    static void ChildAcl(IntPtr token,SecurityIdentifier logon) {
        var acl=new RawSecurityDescriptor("D:(A;;GA;;;"+logon.Value+")(A;;RC;;;OW)").DiscretionaryAcl;
        var bytes=new byte[acl.BinaryLength];
        acl.GetBinaryForm(bytes,0);
        var data=Marshal.AllocHGlobal(bytes.Length);
        try {
            Marshal.Copy(bytes,0,data,bytes.Length);
            Check(SetTokenInformation(token,6,ref data,IntPtr.Size),"child default permissions");
        } finally { Marshal.FreeHGlobal(data); }
    }
    static int OfflineChild(string[] args) {
        using (var identity=WindowsIdentity.GetCurrent()) {
            if (identity.User.Value!=args[1] || new WindowsPrincipal(identity).IsInRole(WindowsBuiltInRole.Administrator))
                throw new Exception("Incorrect sandbox identity");
            CheckOffline();
            var sids = new System.Collections.Generic.List<SecurityIdentifier>();
            var logon=LogonId(identity.Token);
            sids.AddRange(Take("ICE_ROOT_CAPABILITIES").Split(',').Select(s=>new SecurityIdentifier(s)));
            sids.Add(logon);
            sids.Add(identity.User);
            sids.Add(new SecurityIdentifier(WellKnownSidType.WorldSid,null));
            var entries=sids.Select(s=>{
                byte[] bytes=new byte[s.BinaryLength]; s.GetBinaryForm(bytes,0);
                var a=new SidAttr {sid=Marshal.AllocHGlobal(bytes.Length)};
                Marshal.Copy(bytes,0,a.sid,bytes.Length);
                return a;
            }).ToArray();
            IntPtr token;
            // DISABLE_MAX_PRIVILEGE | WRITE_RESTRICTED. User ACLs still
            // control reads; writes require the current request's capability.
            Check(CreateRestrictedToken(identity.Token,13,0,IntPtr.Zero,0,IntPtr.Zero,
                (uint)entries.Length,entries,out token),"restrict worker");
            foreach (var entry in entries) Marshal.FreeHGlobal(entry.sid);
            try {
                ChildAcl(token,logon);
                string exe=Take("ICE_RUN_EXE"),line=Take("ICE_RUN_LINE"),cwd=Take("ICE_RUN_CWD");
                string size=Take("ICE_TERMINAL_SIZE");
                if (!String.IsNullOrEmpty(size)) return Terminal(token,exe,line,cwd,size);
                var start=StandardHandles(true);
                ProcessInfo proc;
                Check(CreateProcessAsUserW(token,exe,new StringBuilder(line),IntPtr.Zero,IntPtr.Zero,
                    true,CREATE_SUSPENDED | CREATE_NO_WINDOW,IntPtr.Zero,cwd,ref start,out proc),"start restricted shell");
                return Supervise(proc,null);
            } finally { CloseHandle(token); }
        }
    }
    static string Take(string key) {
        string value=Environment.GetEnvironmentVariable(key);
        Environment.SetEnvironmentVariable(key,null);
        return value;
    }
    static string Unpack(string text) { return Encoding.Unicode.GetString(Convert.FromBase64String(text)); }
    static string FolderKey(string path) {
        using (var sha=System.Security.Cryptography.SHA256.Create())
            return BitConverter.ToString(sha.ComputeHash(Encoding.Unicode.GetBytes(path.ToUpperInvariant()))).Replace("-","").Substring(0,24);
    }
    static SecurityIdentifier Capability(string root) {
        string key=FolderKey(root);
        return new SecurityIdentifier("S-1-5-21-"+Convert.ToUInt32(key.Substring(0,8),16)+"-"+
               Convert.ToUInt32(key.Substring(8,8),16)+"-"+Convert.ToUInt32(key.Substring(16,8),16)+"-1010");
    }
    sealed class Grant : IDisposable {
        string root, key, file;
        SecurityIdentifier user;
        public SecurityIdentifier capability;
        FileStream lease;
        public Grant(string folder,SecurityIdentifier account,bool cleanup) {
            root=folder; user=account;
            key=FolderKey(root);
            capability=Capability(root);
            file=Path.Combine(AppDomain.CurrentDomain.BaseDirectory,"..","lease-"+key);
            if (cleanup) { Dispose(); return; }
            try {
                Locked(delegate {
                    lease=new FileStream(file,FileMode.OpenOrCreate,FileAccess.ReadWrite,FileShare.ReadWrite);
                    Access(root,user,true); Access(root,capability,true);
                });
            } catch { Dispose(); throw; }
        }
        void Locked(Action action) {
            using (var mutex=new Mutex(false,@"Local\iceCoder.acl."+key)) {
                try { mutex.WaitOne(); } catch (AbandonedMutexException) {}
                try { action(); } finally { mutex.ReleaseMutex(); }
            }
        }
        public void Dispose() {
            Locked(delegate {
                if (lease!=null) { lease.Dispose(); lease=null; }
                if (!File.Exists(file)) return;
                FileStream last;
                try { last=File.Open(file,FileMode.Open,FileAccess.ReadWrite,FileShare.None); }
                catch (IOException e) { if ((e.HResult&65535)==32) return; throw; }
                using (last) {
                    if (Directory.Exists(root)) { Access(root,capability,false); Access(root,user,false); }
                }
                File.Delete(file);
            });
        }
    }

    static int Offline(string[] args) {
        string[] record=((string)Microsoft.Win32.Registry.GetValue(
            @"HKEY_CURRENT_USER\Software\iceCoder\SandboxV1","Identity","")).Split('|');
        if (record.Length!=3 || !System.Text.RegularExpressions.Regex.IsMatch(record[0],"^icebox_[0-9a-f]{12}$"))
            throw new Exception("Offline sandbox setup missing");
        var user=new SecurityIdentifier(record[1]);
        if (!user.Equals(new NTAccount(Environment.MachineName,record[0]).Translate(typeof(SecurityIdentifier))))
            throw new Exception("Sandbox identity changed");
        var group=new SecurityIdentifier((string)Microsoft.Win32.Registry.GetValue(
            @"HKEY_CURRENT_USER\Software\iceCoder\SandboxV1","WorkspaceGroup",""));
        if (!group.Equals(new NTAccount(Environment.MachineName,record[0]+"_g").Translate(typeof(SecurityIdentifier))))
            throw new Exception("Sandbox group changed");
        string folder=AppDomain.CurrentDomain.BaseDirectory, root=args[0], cwd=args[1];
        string home=Path.GetFullPath(Path.Combine(folder,"..","home-"+FolderKey(root)));
        bool probing=args.Length==7 && args[5]=="--probe-bash";
        if (probing) cwd=home;
        var roots=Unpack(args[4]).Split('\n').Where(r=>r.Length!=0).Concat(
            probing ? new []{home} : new []{root,home}).Distinct().ToArray();
        string lease=Path.Combine(folder,"..",args[2]+".lock");
        if (args[3]=="--release-account") {
            if (File.Exists(lease)) {
                foreach (var dir in roots) new Grant(dir,group,true);
                File.Delete(lease);
            }
            return 0;
        }
        var grants=new System.Collections.Generic.List<Grant>();
        Directory.CreateDirectory(home);
        try {
            Access(folder,user,true,true);
            string shell=Path.Combine(Environment.SystemDirectory,"cmd.exe");
            bool bash=args.Length==7 && (args[5]=="--bash" || args[5]=="--probe-bash");
            if (bash) shell=args[6];
            string opts=bash ? (args[5]=="--probe-bash" ? " --noprofile --norc -c \"echo ICE_BASH_$BASH_VERSION\"" : " --noprofile --norc -i")
                : args.Length>5 ? " /d /s /c \""+Unpack(args[5])+"\"" : " /d";
            foreach (string name in new []{"TEMP","TMP","HOME","USERPROFILE","APPDATA","LOCALAPPDATA"})
                Environment.SetEnvironmentVariable(name,home);
            Environment.SetEnvironmentVariable("PS1","$ ");
            Environment.SetEnvironmentVariable("HISTFILE","/dev/null");
            Environment.SetEnvironmentVariable("NODE_OPTIONS","--preserve-symlinks --preserve-symlinks-main");
            Environment.SetEnvironmentVariable("GIT_CONFIG_COUNT","1");
            Environment.SetEnvironmentVariable("GIT_CONFIG_KEY_0","safe.directory");
            Environment.SetEnvironmentVariable("GIT_CONFIG_VALUE_0",root.Replace('\\','/'));
            Environment.SetEnvironmentVariable("GIT_CONFIG_NOSYSTEM","1");
            Environment.SetEnvironmentVariable("PATH",Path.Combine(folder,"bin")+";"+Environment.GetEnvironmentVariable("PATH"));
            string helper=System.Reflection.Assembly.GetExecutingAssembly().Location;
            var command=new StringBuilder("\""+helper+"\" --offline-child "+user.Value);
            Environment.SetEnvironmentVariable("ICE_RUN_EXE",shell);
            Environment.SetEnvironmentVariable("ICE_RUN_LINE","\""+shell+"\""+opts);
            Environment.SetEnvironmentVariable("ICE_RUN_CWD",cwd);
            Environment.SetEnvironmentVariable("ICE_ROOT_CAPABILITIES",string.Join(",",roots.Select(r=>Capability(r).Value)));
            string block=string.Join("\0",Environment.GetEnvironmentVariables().Cast<System.Collections.DictionaryEntry>()
                .Select(entry=>entry.Key+"="+entry.Value).OrderBy(v=>v,StringComparer.OrdinalIgnoreCase))+"\0\0";
            IntPtr env=Marshal.StringToHGlobalUni(block);
            try {
                string hex=record[2];
                var bytes=Enumerable.Range(0,hex.Length/2).Select(i=>Convert.ToByte(hex.Substring(i*2,2),16)).ToArray();
                byte[] secret=System.Security.Cryptography.ProtectedData.Unprotect(bytes,null,System.Security.Cryptography.DataProtectionScope.CurrentUser);
                ProcessInfo proc;
                var start=StandardHandles(false);
                try {
                    Check(CreateProcessWithLogonW(record[0],".",Encoding.Unicode.GetString(secret),0,
                        helper,command,CREATE_UNICODE_ENVIRONMENT | CREATE_SUSPENDED | CREATE_NO_WINDOW,
                        env,folder,ref start,out proc),"open offline worker");
                } finally { Array.Clear(secret,0,secret.Length); }
                return Supervise(proc,delegate(IntPtr handle) {
                    File.WriteAllText(lease,"active");
                    foreach(var dir in roots) {
                        if ((File.GetAttributes(dir)&FileAttributes.ReparsePoint)!=0) throw new Exception("Unexpected directory link");
                        grants.Add(new Grant(dir,group,false));
                    }
                });
            } finally { Marshal.FreeHGlobal(env); }
        } finally {
            foreach (var grant in grants) grant.Dispose();
            File.Delete(lease);
        }
    }
`;
