// WFP ALE rules are scoped to one randomly-created local SID. They don't
// depend on the state of the user's Private/Public Defender Firewall profiles.
export const NETWORK_FILTERS = String.raw`
using System;
using System.Runtime.InteropServices;
using System.Security.AccessControl;

public static class IceNetwork {
    const string Lib = "fwpuclnt.dll";
    [DllImport(Lib)] static extern uint FwpmEngineOpen0(IntPtr host, uint auth, IntPtr identity, IntPtr session, out IntPtr engine);
    [DllImport(Lib)] static extern uint FwpmEngineClose0(IntPtr engine);
    [DllImport(Lib)] static extern uint FwpmTransactionBegin0(IntPtr engine, uint flags);
    [DllImport(Lib)] static extern uint FwpmTransactionCommit0(IntPtr engine);
    [DllImport(Lib)] static extern uint FwpmTransactionAbort0(IntPtr engine);
    [DllImport(Lib)] static extern uint FwpmFilterAdd0(IntPtr engine, ref Filter filter, IntPtr sd, out ulong id);
    [DllImport(Lib)] static extern uint FwpmFilterDeleteByKey0(IntPtr engine, ref Guid key);

    [StructLayout(LayoutKind.Sequential)] struct Blob { public uint size; public IntPtr data; }
    [StructLayout(LayoutKind.Sequential)] struct Value { public uint type; public IntPtr data; }
    [StructLayout(LayoutKind.Sequential)] struct Condition { public Guid field; public uint match; public Value value; }
    [StructLayout(LayoutKind.Sequential)] struct Filter {
        public Guid key;
        public IntPtr name, description;
        public uint flags;
        public IntPtr provider;
        public Blob providerData;
        public Guid layer, subLayer;
        public Value weight;
        public uint count;
        public IntPtr conditions;
        public uint action;
        public Guid actionType;
        public ulong context0, context1;
        public IntPtr reserved;
        public ulong id;
        public Value effectiveWeight;
    }
    static void Check(uint status) {
        if (status != 0) throw new InvalidOperationException("Windows filtering error " + status.ToString("X8"));
    }
    static IntPtr Store(object value) {
        IntPtr result = Marshal.AllocHGlobal(Marshal.SizeOf(value));
        Marshal.StructureToPtr(value,result,false);
        return result;
    }
    public static void Apply(string sid, bool install) {
        if (IntPtr.Size != 8 || Marshal.SizeOf(typeof(Filter)) != 200) throw new PlatformNotSupportedException();
        // FWPM_CONDITION_ALE_USER_ID matches FWP_ACTRL_MATCH_FILTER for this SID only.
        var sd = new RawSecurityDescriptor("D:(A;;CC;;;" + sid + ")");
        byte[] bytes = new byte[sd.BinaryLength];
        sd.GetBinaryForm(bytes,0);
        var blob = new Blob { size=(uint)bytes.Length, data=Marshal.AllocHGlobal(bytes.Length) };
        Marshal.Copy(bytes,0,blob.data,bytes.Length);
        var cond = new Condition { field=new Guid("af043a0a-b34d-4f86-979c-c90371af6e66"),
            value=new Value { type=14, data=Store(blob) } };
        var filter = new Filter { flags=1, count=1, conditions=Store(cond), action=0x1001,
            name=Marshal.StringToHGlobalUni("iceCoder offline sandbox " + sid),
            subLayer=new Guid("eebecc03-ced4-4380-819a-2734397b2b74") };
        IntPtr engine;
        Check(FwpmEngineOpen0(IntPtr.Zero,10,IntPtr.Zero,IntPtr.Zero,out engine));
        try {
            Check(FwpmTransactionBegin0(engine,0));
            foreach (var layer in new [] { "c38d57d1-05a7-4c33-904f-7fbceee60e82", "4a72393b-319f-44bc-84c3-ba54dcb3b6b4",
                    "e1cd9fe7-f4b5-4273-96c0-592e487b8650", "a3b42c97-9f04-4672-b87e-cee9c483257f" }) {
                filter.layer = new Guid(layer);
                byte[] hash = System.Security.Cryptography.SHA256.Create().ComputeHash(
                    System.Text.Encoding.UTF8.GetBytes("iceCoder offline " + sid + layer));
                Array.Resize(ref hash,16);
                filter.key = new Guid(hash);
                ulong id;
                if (install) Check(FwpmFilterAdd0(engine,ref filter,IntPtr.Zero,out id));
                else Check(FwpmFilterDeleteByKey0(engine,ref filter.key));
            }
            Check(FwpmTransactionCommit0(engine));
        } catch { FwpmTransactionAbort0(engine); throw; }
        finally {
            FwpmEngineClose0(engine);
            Marshal.FreeHGlobal(filter.name);
            Marshal.FreeHGlobal(filter.conditions);
            Marshal.FreeHGlobal(cond.value.data);
            Marshal.FreeHGlobal(blob.data);
        }
    }
}
`;
