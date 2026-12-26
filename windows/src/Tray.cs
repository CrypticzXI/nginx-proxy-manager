// npm-tray.exe: notification area icon that shows the state of the service and controls it.
//
//   --open   also open the admin interface (the Start menu shortcut)
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Reflection;
using System.ServiceProcess;
using System.Threading;
using System.Windows.Forms;

[assembly: AssemblyTitle("Nginx Proxy Manager")]
[assembly: AssemblyProduct("Nginx Proxy Manager")]

namespace NginxProxyManager
{
    static class TrayProgram
    {
        [STAThread]
        static void Main(string[] args)
        {
            bool open = args.Length > 0 && args[0] == "--open";
            bool first;
            using (Mutex mutex = new Mutex(true, @"Local\NginxProxyManagerTray", out first))
            {
                if (!first)
                {
                    if (open)
                    {
                        Tray.OpenAdmin();
                    }
                    return;
                }
                Application.EnableVisualStyles();
                Application.Run(new Tray(open));
                GC.KeepAlive(mutex);
            }
        }
    }

    class Tray : ApplicationContext
    {
        const string ServiceName = "NginxProxyManager";
        const string Title = "Nginx Proxy Manager";

        static readonly string App = Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location);
        static readonly string Root = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), ServiceName);

        readonly NotifyIcon icon = new NotifyIcon();
        readonly System.Windows.Forms.Timer timer = new System.Windows.Forms.Timer();
        readonly MenuItem status = new MenuItem();
        readonly MenuItem start;
        readonly MenuItem stop;
        readonly MenuItem restart;

        public Tray(bool open)
        {
            start = new MenuItem("Start", (s, e) => Control("--start"));
            stop = new MenuItem("Stop", (s, e) => Control("--stop"));
            restart = new MenuItem("Restart", (s, e) => Control("--restart"));
            status.Enabled = false;

            MenuItem admin = new MenuItem("Open admin interface", (s, e) => OpenAdmin());
            admin.DefaultItem = true;

            icon.Icon = Icon.ExtractAssociatedIcon(Assembly.GetExecutingAssembly().Location);
            icon.ContextMenu = new ContextMenu(new MenuItem[] {
                status,
                new MenuItem("-"),
                admin,
                new MenuItem("-"),
                start,
                stop,
                restart,
                new MenuItem("-"),
                new MenuItem("Edit settings", (s, e) => Notepad("settings.env")),
                new MenuItem("View service log", (s, e) => Notepad(@"data\logs\service.log")),
                new MenuItem("-"),
                new MenuItem("Close this icon", (s, e) => Exit()),
            });
            icon.DoubleClick += (s, e) => OpenAdmin();
            icon.Visible = true;

            timer.Interval = 3000;
            timer.Tick += (s, e) => UpdateStatus();
            timer.Start();
            UpdateStatus();

            if (open)
            {
                OpenAdmin();
            }
        }

        void Exit()
        {
            timer.Stop();
            icon.Visible = false;
            ExitThread();
        }

        static ServiceControllerStatus? GetStatus()
        {
            try
            {
                using (ServiceController service = new ServiceController(ServiceName))
                {
                    return service.Status;
                }
            }
            catch (InvalidOperationException)
            {
                return null;
            }
        }

        void UpdateStatus()
        {
            ServiceControllerStatus? current = GetStatus();
            string text = current == null ? "Not installed" : current.ToString();
            if (status.Text != text)
            {
                status.Text = text;
                icon.Text = Title + ": " + text;
            }
            start.Enabled = current == ServiceControllerStatus.Stopped;
            stop.Enabled = restart.Enabled = current == ServiceControllerStatus.Running;
        }

        public static void OpenAdmin()
        {
            if (GetStatus() != ServiceControllerStatus.Running)
            {
                MessageBox.Show("The service is not running. Start it from the icon next to the clock.", Title);
                return;
            }
            int port = 81;
            try
            {
                int configured;
                if (int.TryParse(File.ReadAllText(Path.Combine(Root, @"public\admin-port.txt")).Trim(), out configured)
                    && configured > 0 && configured < 65536)
                {
                    port = configured;
                }
            }
            catch (IOException)
            {
                // Not written yet
            }
            catch (UnauthorizedAccessException)
            {
            }
            Run("http://localhost:" + port, "", false);
        }

        static void Control(string argument)
        {
            Run(Path.Combine(App, "npm-service.exe"), argument, true);
        }

        // Only administrators can read these files
        static void Notepad(string file)
        {
            Run(Path.Combine(Environment.SystemDirectory, "notepad.exe"), "\"" + Path.Combine(Root, file) + "\"", true);
        }

        static void Run(string file, string arguments, bool elevate)
        {
            ProcessStartInfo info = new ProcessStartInfo(file, arguments);
            info.UseShellExecute = true;
            if (elevate)
            {
                info.Verb = "runas";
                info.WindowStyle = file.EndsWith("npm-service.exe") ? ProcessWindowStyle.Hidden : ProcessWindowStyle.Normal;
            }
            try
            {
                using (Process.Start(info))
                {
                }
            }
            catch (Win32Exception)
            {
                // The user said no to the elevation prompt
            }
        }
    }
}
