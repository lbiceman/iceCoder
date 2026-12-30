import { WINDOWS_ACCOUNT_LAUNCHER } from './windows-account-launcher.js';
/** Built by the system .NET Framework compiler on first use. */
export const WINDOWS_LAUNCHER = String.raw`// Minimal .NET Framework launcher. The helper runs under the host account.
// Only the child receives the AppContainer token. No network capabilities.
using System;
using System.IO;
using System.Linq;
using System.Text;
using System.Threading;
using System.ComponentModel;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Runtime.InteropServices;

static class Sandbox {
    const string Kernel = "kernel32.dll";
    const uint CREATE_NO_WINDOW = 0x08000000;
    const uint CREATE_SUSPENDED = 0x4;
    const uint EXTENDED_STARTUPINFO_PRESENT = 0x80000;
    const uint CREATE_UNICODE_ENVIRONMENT = 0x400;
    const int STARTF_USESHOWWINDOW = 0x1;
    const int STARTF_USESTDHANDLES = 0x100;
    const short SW_HIDE = 0;
    [StructLayout(LayoutKind.Sequential)] struct Capabilities {
        public IntPtr sid, capabilities;
        public uint count, reserved;
    }
    [StructLayout(LayoutKind.Sequential)] struct Startup {
        public int size;
        public IntPtr reserved, desktop, title;
        public int x,y,xSize,ySize,xChars,yChars,fill,flags;
        public short show, reserved2;
        public IntPtr reserved3, stdin, stdout, stderr, attributes;
    }
    [StructLayout(LayoutKind.Sequential)] struct ProcessInfo {
        public IntPtr process, thread;
        public uint pid, tid;
    }
    [DllImport("userenv.dll", CharSet=CharSet.Unicode)] static extern int CreateAppContainerProfile(
        string name, string display, string description, IntPtr capabilities, int count, out IntPtr sid);
    [DllImport("userenv.dll", CharSet=CharSet.Unicode)] static extern int DeriveAppContainerSidFromAppContainerName(string name, out IntPtr sid);
    [DllImport("userenv.dll", CharSet=CharSet.Unicode)] static extern int DeleteAppContainerProfile(string name);
    [DllImport(Kernel, SetLastError=true)] static extern bool InitializeProcThreadAttributeList(IntPtr attrs, int count, int flags, ref IntPtr size);
    [DllImport(Kernel, SetLastError=true)] static extern bool UpdateProcThreadAttribute(IntPtr attrs, int flags, IntPtr key, IntPtr data, IntPtr size, IntPtr previous, IntPtr length);
    [DllImport(Kernel, CharSet=CharSet.Unicode, SetLastError=true)] static extern bool CreateProcess(
        string image, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env,
        string cwd, ref Startup start, out ProcessInfo info);
    [DllImport(Kernel)] static extern IntPtr GetStdHandle(int which);
    [DllImport(Kernel, SetLastError=true)] static extern bool SetHandleInformation(IntPtr h, uint mask, uint flags);
    [DllImport(Kernel, SetLastError=true)] static extern IntPtr CreateJobObject(IntPtr sa, string name);
    [DllImport(Kernel, SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job, int type, byte[] data, int len);
    [DllImport(Kernel, SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport(Kernel, SetLastError=true)] static extern bool GetExitCodeProcess(IntPtr p, out int code);
    [DllImport(Kernel, SetLastError=true)] static extern uint WaitForSingleObject(IntPtr p, uint ms);
    [DllImport(Kernel, SetLastError=true)] static extern uint ResumeThread(IntPtr t);
    [DllImport(Kernel)] static extern bool TerminateProcess(IntPtr p, uint code);
    [DllImport(Kernel)] static extern bool CloseHandle(IntPtr p);
    static void Check(bool ok, string step) {
        if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error(),step + " (" + Marshal.GetLastWin32Error() + ")");
    }
    static void Access(string path, SecurityIdentifier sid, bool grant, bool readOnly = false) {
        DirectoryInfo dir = new DirectoryInfo(path);
        DirectorySecurity acl = dir.GetAccessControl(AccessControlSections.Access);
        if (grant) {
            var rule = new FileSystemAccessRule(sid, readOnly ? FileSystemRights.ReadAndExecute : FileSystemRights.Modify,
                InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit,
                PropagationFlags.None, AccessControlType.Allow);
            if (acl.GetAccessRules(true,false,typeof(SecurityIdentifier)).Cast<FileSystemAccessRule>()
                .Any(entry => entry.IdentityReference.Equals(sid) && entry.AccessControlType == AccessControlType.Allow)) return;
            acl.AddAccessRule(rule);
        } else acl.PurgeAccessRules(sid);
        dir.SetAccessControl(acl);
    }

    static int Launch(string cwd, string line, IntPtr sid, string bash, bool probe) {
        IntPtr zero = IntPtr.Zero;
        var caps = new Capabilities { sid=sid };
        IntPtr cap = Marshal.AllocHGlobal(Marshal.SizeOf(caps));
        Marshal.StructureToPtr(caps,cap,false);
        var start = new Startup();
        start.size = Marshal.SizeOf(start);
        // windowsHide on the Node launcher does not control native grandchildren.
        // Leave the interactive shell attached to its existing terminal.
        bool interactive = line == null && !probe;
        start.flags = STARTF_USESTDHANDLES | (interactive ? 0 : STARTF_USESHOWWINDOW);
        start.show = SW_HIDE;
        start.stdin = GetStdHandle(-10); start.stdout = GetStdHandle(-11); start.stderr = GetStdHandle(-12);
        IntPtr size = zero;
        InitializeProcThreadAttributeList(zero,2,0,ref size);
        start.attributes = Marshal.AllocHGlobal(size);
        Check(InitializeProcThreadAttributeList(start.attributes,2,0,ref size),"initialize attributes");
        Check(UpdateProcThreadAttribute(start.attributes,0,(IntPtr)0x20009,cap,
            (IntPtr)Marshal.SizeOf(caps),zero,zero),"AppContainer token");
        var handles = new []{start.stdin,start.stdout,start.stderr}.Distinct().ToArray();
        foreach (var h in handles) Check(SetHandleInformation(h,1,1),"stdio inheritance");
        IntPtr list = Marshal.AllocHGlobal(IntPtr.Size * handles.Length);
        Marshal.Copy(handles,0,list,handles.Length);
        Check(UpdateProcThreadAttribute(start.attributes,0,(IntPtr)0x20002,list,
            (IntPtr)(IntPtr.Size * handles.Length),zero,zero),"stdio handles");

        // Kill descendants on exit, including termination of the launcher.
        IntPtr job = CreateJobObject(zero,null);
        Check(job!=zero,"create job");
        var limits = new byte[IntPtr.Size==8 ? 144 : 112];
        BitConverter.GetBytes(0x2000 | 0x8).CopyTo(limits,16); // KILL_ON_JOB_CLOSE, ACTIVE_PROCESS
        BitConverter.GetBytes(64).CopyTo(limits,IntPtr.Size==8 ? 40 : 28);
        Check(SetInformationJobObject(job,9,limits,limits.Length),"configure job");
        var shell = bash ?? Path.Combine(Environment.SystemDirectory,"cmd.exe");
        var options = bash == null
            ? " /d" + (line == null ? "" : " /s /c \""+line+"\"")
            : " --noprofile --norc " + (probe ? "-c \"echo ICE_BASH_$BASH_VERSION\"" : "-i");
        var cmd = new StringBuilder("\""+shell+"\""+options);
        ProcessInfo proc;
        uint creation = EXTENDED_STARTUPINFO_PRESENT | CREATE_SUSPENDED;
        if (!interactive) creation |= CREATE_NO_WINDOW;
        Check(CreateProcess(shell,cmd,zero,zero,true,creation,zero,cwd,ref start,out proc),"launch isolated shell");
        try {
            Check(AssignProcessToJobObject(job,proc.process),"attach job");
            // Ctrl+C is broadcast to the entire ConPTY console. The interactive
            // shell handles it; exiting the supervisor would close the Job and
            // kill the shell as well. Register after spawning the child.
            if (interactive) Console.CancelKeyPress += delegate(object sender, ConsoleCancelEventArgs e) {
                if (e.SpecialKey == ConsoleSpecialKey.ControlC) e.Cancel = true;
            };
            Check(ResumeThread(proc.thread)!=uint.MaxValue,"start shell");
            Check(WaitForSingleObject(proc.process,uint.MaxValue)==0,"wait for shell");
            int code;
            Check(GetExitCodeProcess(proc.process,out code),"read exit code");
            return code;
        } finally {
            TerminateProcess(proc.process,125);
            CloseHandle(job);
            CloseHandle(proc.thread);
            CloseHandle(proc.process);
        }
    }

    static void Release(string root,string id,string lockPath,IntPtr sid) {
        if (!File.Exists(lockPath)) return;
        FileStream last;
        try { last = File.Open(lockPath,FileMode.Open,FileAccess.ReadWrite,FileShare.None); }
        catch (IOException e) { if ((e.HResult & 0xffff)==32) return; throw; }
        using (last) {
            if (Directory.Exists(root)) Access(root,new SecurityIdentifier(sid),false);
        }
        File.Delete(lockPath);
        DeleteAppContainerProfile(id);
    }

    static int Run(string[] args) {
        string root = args[0], cwd = args[1], id = args[2];
        bool cleanup = args.Length>3 && args[3]=="--cleanup";
        bool probe = args.Length == 5 && args[3] == "--probe-bash";
        string bash = args.Length == 5 && (probe || args[3] == "--bash") ? args[4] : null;
        string line = args.Length>3 && !cleanup && bash==null ? Encoding.Unicode.GetString(Convert.FromBase64String(args[3])) : null;
        using (var mutex = new Mutex(false, @"Local\"+id)) {
            try { mutex.WaitOne(); } catch (AbandonedMutexException) {}
            FileStream lease = null;
            IntPtr sid = IntPtr.Zero;
            string lockPath = Path.Combine(AppDomain.CurrentDomain.BaseDirectory,"..",id+".lock");
            try {
                if (cleanup) {
                    Marshal.ThrowExceptionForHR(DeriveAppContainerSidFromAppContainerName(id,out sid));
                    Release(root,id,lockPath,sid);
                    return 0;
                }
                int hr = CreateAppContainerProfile(id,id,id,IntPtr.Zero,0,out sid);
                if (hr==unchecked((int)0x800700b7)) hr = DeriveAppContainerSidFromAppContainerName(id,out sid);
                Marshal.ThrowExceptionForHR(hr);
                lease = new FileStream(lockPath,FileMode.OpenOrCreate,FileAccess.ReadWrite,FileShare.ReadWrite);
                string bin = Path.Combine(AppDomain.CurrentDomain.BaseDirectory,"bin");
                if (!probe) {
                    if (Directory.Exists(bin)) Access(bin,new SecurityIdentifier(sid),true,true);
                    Access(root,new SecurityIdentifier(sid),true);
                }
            } catch {
                if (lease != null) {
                    lease.Dispose();
                    Release(root,id,lockPath,sid);
                }
                throw;
            } finally { mutex.ReleaseMutex(); }
            try {
                // Windows appends Packages/<id>/AC to LOCALAPPDATA itself.
                string home = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),"Packages",id,"AC","Temp");
                foreach (string key in new []{"TEMP","TMP","USERPROFILE","HOME","APPDATA"})
                    Environment.SetEnvironmentVariable(key,home);
                string tools = Path.Combine(AppDomain.CurrentDomain.BaseDirectory,"bin");
                Environment.SetEnvironmentVariable("PATH",tools+";"+Environment.GetEnvironmentVariable("PATH"));
                // Node otherwise resolves scripts by enumerating the root of
                // each drive, which the AppContainer is not allowed to do.
                Environment.SetEnvironmentVariable("NODE_OPTIONS","--preserve-symlinks --preserve-symlinks-main");
                // Check the staged Node runtime, which may differ from Electron.
                if (bash == null && args.Length == 5 && File.Exists(Path.Combine(tools,"node.exe"))) {
                    var version = System.Diagnostics.FileVersionInfo.GetVersionInfo(Path.Combine(tools,"node.exe"));
                    if (version.FileMajorPart == 22 && version.FileMinorPart >= 8) {
                        line = Encoding.Unicode.GetString(Convert.FromBase64String(args[4]));
                        Console.Error.WriteLine("[iceCoder] Windows AppContainer: node --test uses --experimental-test-isolation=none.");
                    }
                }
                // A failed MSYS initialization can leave a stack dump. Keep
                // probe output and files out of the user's terminal/project.
                return Launch(probe ? home : cwd,line,sid,bash,probe);
            } finally {
                try { mutex.WaitOne(); } catch (AbandonedMutexException) {}
                try {
                    lease.Dispose();
                    Release(root,id,lockPath,sid);
                } finally { mutex.ReleaseMutex(); }
            }
        }
    }
    ${WINDOWS_ACCOUNT_LAUNCHER}
    static int Main(string[] args) {
        try {
            if (args[0]=="--offline-child") return OfflineChild(args);
            if (args.Length>=5 && (args[3]=="--account" || args[3]=="--release-account")) return Offline(args);
            return Run(args);
        }
        catch (Exception e) { Console.Error.WriteLine("[iceCoder sandbox] "+e.Message); return 125; }
    }
}`;
