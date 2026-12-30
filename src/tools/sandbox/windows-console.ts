// ConPTY must be created on the worker's logon, not the host's console.
// The parent sends newline-delimited resize messages and base64 input.
export const ACCOUNT_CONSOLE = String.raw`
    [DllImport(Kernel,SetLastError=true)] static extern bool SetStdHandle(int which,IntPtr handle);
    [DllImport(Kernel,SetLastError=true)] static extern bool CreatePipe(out IntPtr r,out IntPtr w,IntPtr attr,int size);
    [DllImport(Kernel)] static extern int CreatePseudoConsole(int size,IntPtr input,IntPtr output,int flags,out IntPtr console);
    [DllImport(Kernel)] static extern int ResizePseudoConsole(IntPtr console,int size);
    [DllImport(Kernel)] static extern void ClosePseudoConsole(IntPtr console);

    static int ConsoleSize(string value) {
        string[] pair=value.Split(',');
        int cols=int.Parse(pair[0]),rows=int.Parse(pair[1]);
        return Math.Min(500,Math.Max(2,cols)) | (Math.Min(250,Math.Max(1,rows))<<16);
    }
    static int Terminal(IntPtr token,string exe,string line,string cwd,string size) {
        IntPtr input,write,read,output,console,zero=IntPtr.Zero;
        Check(CreatePipe(out input,out write,zero,0),"input pipe");
        Check(CreatePipe(out read,out output,zero,0),"output pipe");
        Marshal.ThrowExceptionForHR(CreatePseudoConsole(ConsoleSize(size),input,output,0,out console));
        CloseHandle(input); CloseHandle(output);
        var source=new FileStream(new Microsoft.Win32.SafeHandles.SafeFileHandle(read,true),FileAccess.Read);
        var sink=new FileStream(new Microsoft.Win32.SafeHandles.SafeFileHandle(write,true),FileAccess.Write);
        var incoming=Console.In;
        var outgoing=Console.OpenStandardOutput();
        foreach (int n in new []{-10,-11,-12}) SetStdHandle(n,IntPtr.Zero);
        Thread drain=new Thread(delegate() {
            try { source.CopyTo(outgoing); } catch(IOException) {}
        });
        drain.IsBackground=true;
        drain.Start();
        try {
            var start=new Startup {size=Marshal.SizeOf(typeof(Startup))};
            IntPtr length=zero;
            InitializeProcThreadAttributeList(zero,1,0,ref length);
            start.attributes=Marshal.AllocHGlobal(length);
            Check(InitializeProcThreadAttributeList(start.attributes,1,0,ref length),"terminal attributes");
            Check(UpdateProcThreadAttribute(start.attributes,0,(IntPtr)0x20016,console,
                (IntPtr)IntPtr.Size,zero,zero),"attach terminal");
            ProcessInfo proc;
            Check(CreateProcessAsUserW(token,exe,new StringBuilder(line),zero,zero,false,0x80004,
                zero,cwd,ref start,out proc),"start terminal");
            Thread feed=new Thread(delegate() {
                try {
                    string msg;
                    while ((msg=incoming.ReadLine())!=null) {
                        if (msg.StartsWith("r")) ResizePseudoConsole(console,ConsoleSize(msg.Substring(1)));
                        else if (msg.StartsWith("d")) {
                            byte[] data=Convert.FromBase64String(msg.Substring(1));
                            sink.Write(data,0,data.Length); sink.Flush();
                        }
                    }
                } catch (IOException) {} finally { sink.Dispose(); }
            });
            feed.IsBackground=true;
            feed.Start();
            return Supervise(proc,null);
        } finally { ClosePseudoConsole(console); drain.Join(1500); }
    }
`;
