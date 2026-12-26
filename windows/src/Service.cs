// npm-service.exe: the Windows service around supervisor.js, plus the few things the
// installer and the tray icon need administrator rights for.
//
//   (no arguments)      run by the service control manager
//   --configure         run by the installer after it created the service
//   --unconfigure       run by the uninstaller before it removes the service
//   --start|stop|restart
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.ServiceProcess;
using System.Text;
using System.Threading;

[assembly: AssemblyTitle("Nginx Proxy Manager Service")]
[assembly: AssemblyProduct("Nginx Proxy Manager")]

namespace NginxProxyManager
{
    static class Paths
    {
        public const string ServiceName = "NginxProxyManager";

        public static readonly string App =
            Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location);

        public static readonly string Root = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), ServiceName);

        public static string Settings { get { return Path.Combine(Root, "settings.env"); } }
        public static string Log { get { return Path.Combine(Root, @"data\logs\service.log"); } }
    }

    static class Program
    {
        static int Main(string[] args)
        {
            string command = args.Length > 0 ? args[0] : "";
            try
            {
                switch (command)
                {
                    case "":
                        ServiceBase.Run(new Service());
                        return 0;
                    case "--configure":
                        Setup.Configure();
                        return 0;
                    case "--unconfigure":
                        Setup.Unconfigure();
                        return 0;
                    case "--start":
                        Control(false, true);
                        return 0;
                    case "--stop":
                        Control(true, false);
                        return 0;
                    case "--restart":
                        Control(true, true);
                        return 0;
                    case "--console":
                        // For development: run without the service control manager
                        using (Supervisor supervisor = new Supervisor())
                        {
                            supervisor.Start();
                            Console.ReadLine();
                            supervisor.Stop();
                        }
                        return 0;
                }
                Console.Error.WriteLine("Unknown argument: " + command);
                return 2;
            }
            catch (Exception e)
            {
                Console.Error.WriteLine(e);
                return 1;
            }
        }

        static void Control(bool stop, bool start)
        {
            TimeSpan timeout = TimeSpan.FromSeconds(40);
            using (ServiceController service = new ServiceController(Paths.ServiceName))
            {
                if (stop && service.Status != ServiceControllerStatus.Stopped)
                {
                    service.Stop();
                    service.WaitForStatus(ServiceControllerStatus.Stopped, timeout);
                }
                if (start && service.Status != ServiceControllerStatus.Running)
                {
                    service.Start();
                    service.WaitForStatus(ServiceControllerStatus.Running, timeout);
                }
            }
        }
    }

    class Service : ServiceBase
    {
        readonly Supervisor supervisor = new Supervisor();

        public Service()
        {
            ServiceName = Paths.ServiceName;
            CanShutdown = true;
        }

        protected override void OnStart(string[] args)
        {
            supervisor.Start();
        }

        protected override void OnStop()
        {
            RequestAdditionalTime(20000);
            supervisor.Stop();
        }

        protected override void OnShutdown()
        {
            supervisor.Stop();
        }
    }

    // Keeps node.exe supervisor.js running
    class Supervisor : IDisposable
    {
        const long MaxLogSize = 10 * 1024 * 1024;
        const int RestartDelayMs = 5000;

        readonly object logLock = new object();
        readonly ManualResetEvent stopRequested = new ManualResetEvent(false);
        readonly Job job = new Job();
        Thread thread;

        public void Start()
        {
            thread = new Thread(Run);
            thread.Start();
        }

        public void Stop()
        {
            stopRequested.Set();
            if (thread != null)
            {
                thread.Join(15000);
            }
            // Whatever is still running goes with it
            job.Dispose();
        }

        public void Dispose()
        {
            job.Dispose();
            stopRequested.Dispose();
        }

        void Run()
        {
            do
            {
                try
                {
                    RunOnce();
                }
                catch (Exception e)
                {
                    Log("[Service] " + e);
                }
            }
            while (!stopRequested.WaitOne(RestartDelayMs));
        }

        void RunOnce()
        {
            ProcessStartInfo info = new ProcessStartInfo();
            info.FileName = Path.Combine(Paths.App, @"node\node.exe");
            info.Arguments = "\"" + Path.Combine(Paths.App, @"app\windows\supervisor.js") + "\"";
            info.WorkingDirectory = Paths.App;
            info.UseShellExecute = false;
            info.CreateNoWindow = true;
            info.RedirectStandardInput = true;
            info.RedirectStandardOutput = true;
            info.RedirectStandardError = true;
            info.StandardOutputEncoding = Encoding.UTF8;
            info.StandardErrorEncoding = Encoding.UTF8;
            SetEnvironment(info);

            using (Process process = new Process())
            {
                process.StartInfo = info;
                process.OutputDataReceived += (sender, e) => { if (e.Data != null) Log(e.Data); };
                process.ErrorDataReceived += (sender, e) => { if (e.Data != null) Log(e.Data); };
                process.Start();
                job.Add(process);
                process.BeginOutputReadLine();
                process.BeginErrorReadLine();

                while (!process.WaitForExit(250))
                {
                    if (stopRequested.WaitOne(0))
                    {
                        // This is what tells supervisor.js to stop nginx and the backend
                        process.StandardInput.Close();
                        process.WaitForExit(12000);
                        return;
                    }
                }
                Log("[Service] supervisor.js stopped with exit code " + process.ExitCode);
            }
        }

        static void SetEnvironment(ProcessStartInfo info)
        {
            string temp = Path.Combine(Paths.Root, "tmp");
            Directory.CreateDirectory(temp);

            System.Collections.Specialized.StringDictionary env = info.EnvironmentVariables;
            foreach (KeyValuePair<string, string> setting in ReadSettings())
            {
                env[setting.Key] = setting.Value;
            }

            env["NPM_ROOT"] = Paths.Root.Replace('\\', '/');
            env["NPM_CERTBOT"] = Path.Combine(Paths.App, @"app\windows\run-certbot.py");
            env["CERTBOT_VERSION"] = File.ReadAllText(Path.Combine(Paths.App, @"app\certbot-version.txt")).Trim();
            env["PATH"] = string.Join(";", new string[] {
                Path.Combine(Paths.App, "nginx"),
                Path.Combine(Paths.App, "node"),
                Path.Combine(Paths.App, "openssl"),
                Path.Combine(Paths.App, "python"),
                Environment.SystemDirectory,
            });
            env["TEMP"] = temp;
            env["TMP"] = temp;
            // DNS challenge plugins are installed here; the bundled Python is read-only
            env["PYTHONUSERBASE"] = Path.Combine(Paths.Root, "python");
            env["PYTHONUTF8"] = "1";
            env["PYTHONDONTWRITEBYTECODE"] = "1";
            // The default is a path from the machine openssl.exe was built on. Anyone could create
            // it, and an OpenSSL config can load code.
            env["OPENSSL_CONF"] = Path.Combine(Paths.App, @"openssl\openssl.cnf");
        }

        static List<KeyValuePair<string, string>> ReadSettings()
        {
            List<KeyValuePair<string, string>> settings = new List<KeyValuePair<string, string>>();
            if (!File.Exists(Paths.Settings))
            {
                return settings;
            }
            foreach (string raw in File.ReadAllLines(Paths.Settings))
            {
                string line = raw.Trim();
                int equals = line.IndexOf('=');
                if (line.StartsWith("#") || equals < 1)
                {
                    continue;
                }
                string value = line.Substring(equals + 1).Trim();
                if (value.Length > 1 && (value[0] == '"' || value[0] == '\'') && value[value.Length - 1] == value[0])
                {
                    value = value.Substring(1, value.Length - 2);
                }
                settings.Add(new KeyValuePair<string, string>(line.Substring(0, equals).Trim(), value));
            }
            return settings;
        }

        void Log(string line)
        {
            lock (logLock)
            {
                try
                {
                    FileInfo file = new FileInfo(Paths.Log);
                    Directory.CreateDirectory(file.DirectoryName);
                    if (file.Exists && file.Length > MaxLogSize)
                    {
                        File.Delete(Paths.Log + ".1");
                        File.Move(Paths.Log, Paths.Log + ".1");
                    }
                    File.AppendAllText(Paths.Log, line + Environment.NewLine);
                }
                catch (IOException)
                {
                    // Losing a log line is better than stopping the proxy
                }
                catch (UnauthorizedAccessException)
                {
                }
            }
        }
    }

    // Kills nginx and node when the service ends, however it ends
    class Job : IDisposable
    {
        const int ExtendedLimitInformation = 9;
        const uint KillOnJobClose = 0x2000;

        [StructLayout(LayoutKind.Sequential)]
        struct BasicLimits
        {
            public long PerProcessUserTimeLimit;
            public long PerJobUserTimeLimit;
            public uint LimitFlags;
            public UIntPtr MinimumWorkingSetSize;
            public UIntPtr MaximumWorkingSetSize;
            public uint ActiveProcessLimit;
            public UIntPtr Affinity;
            public uint PriorityClass;
            public uint SchedulingClass;
        }

        [StructLayout(LayoutKind.Sequential)]
        struct ExtendedLimits
        {
            public BasicLimits Basic;
            public ulong ReadOperationCount;
            public ulong WriteOperationCount;
            public ulong OtherOperationCount;
            public ulong ReadTransferCount;
            public ulong WriteTransferCount;
            public ulong OtherTransferCount;
            public UIntPtr ProcessMemoryLimit;
            public UIntPtr JobMemoryLimit;
            public UIntPtr PeakProcessMemoryUsed;
            public UIntPtr PeakJobMemoryUsed;
        }

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern IntPtr CreateJobObject(IntPtr attributes, string name);

        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref ExtendedLimits info, int length);

        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

        [DllImport("kernel32.dll")]
        static extern bool CloseHandle(IntPtr handle);

        IntPtr handle;

        public Job()
        {
            handle = CreateJobObject(IntPtr.Zero, null);
            ExtendedLimits limits = new ExtendedLimits();
            limits.Basic.LimitFlags = KillOnJobClose;
            if (handle == IntPtr.Zero || !SetInformationJobObject(
                handle, ExtendedLimitInformation, ref limits, Marshal.SizeOf(typeof(ExtendedLimits))))
            {
                throw new Win32Exception();
            }
        }

        public void Add(Process process)
        {
            if (!AssignProcessToJobObject(handle, process.Handle))
            {
                throw new Win32Exception();
            }
        }

        public void Dispose()
        {
            if (handle != IntPtr.Zero)
            {
                CloseHandle(handle);
                handle = IntPtr.Zero;
            }
        }
    }

    // The service runs as its own unprivileged account (NT SERVICE\NginxProxyManager), because
    // nginx faces the internet. Everything that account needs is granted here.
    static class Setup
    {
        const string FirewallRule = "Nginx Proxy Manager";
        const string SymlinkPrivilege = "SeCreateSymbolicLinkPrivilege";

        public static void Configure()
        {
            SecurityIdentifier sid = ServiceSid();

            SecureDataDirectory(sid);

            if (!File.Exists(Paths.Settings))
            {
                File.Copy(Path.Combine(Paths.App, @"app\windows\settings.env"), Paths.Settings);
            }

            // certbot keeps its live certificates as symlinks
            Lsa.SetPrivilege(sid, SymlinkPrivilege, true);

            DeleteFirewallRule();
            RunTool("netsh.exe", "advfirewall firewall add rule name=\"" + FirewallRule +
                "\" dir=in action=allow protocol=TCP localport=80,443 program=\"" +
                Path.Combine(Paths.App, @"nginx\nginx.exe") + "\"");

            RunTool("sc.exe", "failure " + Paths.ServiceName + " reset= 86400 actions= restart/5000/restart/5000/restart/60000");
        }

        public static void Unconfigure()
        {
            DeleteFirewallRule();
            Lsa.SetPrivilege(ServiceSid(), SymlinkPrivilege, false);
        }

        // Windows derives the SID of NT SERVICE\<name> from the name: the SHA-1 of the upper case
        // UTF-16 name, as five 32 bit numbers. (sc.exe showsid prints the same.) Looking the name
        // up instead only works while the service exists.
        static SecurityIdentifier ServiceSid()
        {
            using (SHA1 sha1 = SHA1.Create())
            {
                byte[] hash = sha1.ComputeHash(Encoding.Unicode.GetBytes(Paths.ServiceName.ToUpperInvariant()));
                StringBuilder sid = new StringBuilder("S-1-5-80");
                for (int i = 0; i < hash.Length; i += 4)
                {
                    sid.Append('-').Append(BitConverter.ToUInt32(hash, i));
                }
                return new SecurityIdentifier(sid.ToString());
            }
        }

        static void SecureDataDirectory(SecurityIdentifier service)
        {
            // Any user may create directories in ProgramData, so this one can exist already with
            // somebody else's permissions. It holds private keys and passwords.
            DirectoryInfo root = Directory.CreateDirectory(Paths.Root);
            if ((root.Attributes & FileAttributes.ReparsePoint) != 0)
            {
                throw new InvalidOperationException(Paths.Root + " is a link. Remove it and install again.");
            }

            SecurityIdentifier administrators = new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null);
            SecurityIdentifier system = new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null);
            SecurityIdentifier users = new SecurityIdentifier(WellKnownSidType.BuiltinUsersSid, null);

            DirectorySecurity security = new DirectorySecurity();
            security.SetOwner(administrators);
            security.SetAccessRuleProtection(true, false);
            security.AddAccessRule(Allow(administrators, FileSystemRights.FullControl));
            security.AddAccessRule(Allow(system, FileSystemRights.FullControl));
            security.AddAccessRule(Allow(service, FileSystemRights.Modify));
            root.SetAccessControl(security);

            string everything = "\"" + Path.Combine(Paths.Root, "*") + "\"";
            if (root.GetFileSystemInfos().Length > 0)
            {
                // /L: act on links themselves, not on what they point to
                RunTool("icacls.exe", everything + " /setowner *" + service.Value + " /T /L /C /Q");
                RunTool("icacls.exe", everything + " /reset /T /L /C /Q");
            }

            DirectoryInfo shared = Directory.CreateDirectory(Path.Combine(Paths.Root, "public"));
            DirectorySecurity sharedSecurity = shared.GetAccessControl();
            sharedSecurity.AddAccessRule(Allow(users, FileSystemRights.ReadAndExecute));
            shared.SetAccessControl(sharedSecurity);
        }

        static FileSystemAccessRule Allow(IdentityReference who, FileSystemRights rights)
        {
            return new FileSystemAccessRule(who, rights,
                InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit,
                PropagationFlags.None, AccessControlType.Allow);
        }

        static void DeleteFirewallRule()
        {
            // Fails when there is no such rule, which is fine
            RunTool("netsh.exe", "advfirewall firewall delete rule name=\"" + FirewallRule + "\"");
        }

        static int RunTool(string name, string arguments)
        {
            ProcessStartInfo info = new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, name), arguments);
            info.UseShellExecute = false;
            info.CreateNoWindow = true;
            using (Process process = Process.Start(info))
            {
                process.WaitForExit();
                return process.ExitCode;
            }
        }
    }

    static class Lsa
    {
        const uint PolicyLookupNames = 0x800;
        const uint PolicyCreateAccount = 0x10;
        const uint StatusObjectNameNotFound = 0xC0000034;

        [StructLayout(LayoutKind.Sequential)]
        struct ObjectAttributes
        {
            public int Length;
            public IntPtr RootDirectory;
            public IntPtr ObjectName;
            public uint Attributes;
            public IntPtr SecurityDescriptor;
            public IntPtr SecurityQualityOfService;
        }

        [StructLayout(LayoutKind.Sequential)]
        struct LsaString
        {
            public ushort Length;
            public ushort MaximumLength;
            [MarshalAs(UnmanagedType.LPWStr)]
            public string Buffer;
        }

        [DllImport("advapi32.dll")]
        static extern uint LsaOpenPolicy(IntPtr system, ref ObjectAttributes attributes, uint access, out IntPtr policy);

        [DllImport("advapi32.dll")]
        static extern uint LsaAddAccountRights(IntPtr policy, byte[] sid, LsaString[] rights, uint count);

        [DllImport("advapi32.dll")]
        static extern uint LsaRemoveAccountRights(
            IntPtr policy, byte[] sid, [MarshalAs(UnmanagedType.U1)] bool all, LsaString[] rights, uint count);

        [DllImport("advapi32.dll")]
        static extern uint LsaClose(IntPtr policy);

        [DllImport("advapi32.dll")]
        static extern int LsaNtStatusToWinError(uint status);

        public static void SetPrivilege(SecurityIdentifier account, string privilege, bool grant)
        {
            byte[] sid = new byte[account.BinaryLength];
            account.GetBinaryForm(sid, 0);

            LsaString right = new LsaString();
            right.Buffer = privilege;
            right.Length = (ushort)(privilege.Length * 2);
            right.MaximumLength = (ushort)(right.Length + 2);
            LsaString[] rights = new LsaString[] { right };

            ObjectAttributes attributes = new ObjectAttributes();
            attributes.Length = Marshal.SizeOf(typeof(ObjectAttributes));
            IntPtr policy;
            Check(LsaOpenPolicy(IntPtr.Zero, ref attributes, PolicyLookupNames | PolicyCreateAccount, out policy));
            try
            {
                if (grant)
                {
                    Check(LsaAddAccountRights(policy, sid, rights, 1));
                }
                else
                {
                    uint status = LsaRemoveAccountRights(policy, sid, false, rights, 1);
                    if (status != StatusObjectNameNotFound)
                    {
                        Check(status);
                    }
                }
            }
            finally
            {
                LsaClose(policy);
            }
        }

        static void Check(uint status)
        {
            if (status != 0)
            {
                throw new Win32Exception(LsaNtStatusToWinError(status));
            }
        }
    }
}
