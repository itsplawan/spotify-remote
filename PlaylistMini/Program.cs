using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Runtime.Serialization;
using System.Runtime.Serialization.Json;
using System.Text;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
using Windows.Media;
using Windows.Media.Playback;
using Windows.Storage.Streams;

static class Program
{
    [DllImport("user32.dll")]
    static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")]
    static extern bool AllowSetForegroundWindow(int pid);

    [STAThread]
    static void Main()
    {
        bool created;
        EventWaitHandle ev = new EventWaitHandle(false, EventResetMode.AutoReset, "PlaylistMiniToggle_v1", out created);
        if (!created)
        {
            // already running: let it take the foreground, tell it to show or hide itself, then quit
            AllowSetForegroundWindow(-1);
            ev.Set();
            return;
        }
        SetProcessDPIAware();
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        MiniForm f = new MiniForm();
        Thread t = new Thread(delegate ()
        {
            while (true)
            {
                ev.WaitOne();
                try { f.BeginInvoke((MethodInvoker)f.ToggleVisible); }
                catch (Exception) { }
            }
        });
        t.IsBackground = true;
        t.Start();
        Application.Run(f);
    }
}

// The page posts the current track as "now:{json}".
[DataContract]
class NowInfo
{
    [DataMember(Name = "title")] public string title = "";
    [DataMember(Name = "artist")] public string artist = "";
    [DataMember(Name = "album")] public string album = "";
    [DataMember(Name = "img")] public string img = "";
    [DataMember(Name = "playing")] public bool playing = false;
    [DataMember(Name = "muted")] public bool muted = false;
}

class MiniForm : Form
{
    const string Url = "https://spotify.plawan.com.np/mini";
    const string Host = "spotify.plawan.com.np";
    const int DefaultW = 224;   // opens at your settled size (224x54)
    const int DefaultH = 54;
    const int MinW = 200;       // keep the small floor; don't raise it
    const int MinH = 54;
    const int GripPx = 5;       // width of the invisible resize border

    [DllImport("user32.dll")]
    static extern bool ReleaseCapture();
    [DllImport("user32.dll")]
    static extern IntPtr SendMessage(IntPtr h, int m, IntPtr w, IntPtr l);
    [DllImport("dwmapi.dll")]
    static extern int DwmSetWindowAttribute(IntPtr h, int attr, ref int val, int size);
    [DllImport("user32.dll", EntryPoint = "GetWindowLongW")]
    static extern int GetWindowLong(IntPtr h, int index);
    [DllImport("user32.dll", EntryPoint = "SetWindowLongW")]
    static extern int SetWindowLong(IntPtr h, int index, int value);

    WebView2 wv;
    string dataDir;
    string posFile;
    float scale = 1f;
    int grip = 5;
    bool haveSavedPos = false;
    bool haveSavedSize = false;
    Point savedPos = new Point(0, 0);
    Size savedSize = new Size(DefaultW, DefaultH);
    bool sizeLocked = false;    // true once you resize by hand (then the height stops auto-fitting)
    bool manualSize = false;
    bool pinned = true;         // pinned = always on top; unpinned = behaves like a normal window
    Size sizeAtBegin = Size.Empty;
    System.Windows.Forms.Timer retryTimer = new System.Windows.Forms.Timer();

    // Windows media transport controls: powers the OS now-playing overlay and the
    // hardware media keys, even when this window is not focused.
    MediaPlayer mediaPlayer;
    SystemMediaTransportControls smtc;

    public MiniForm()
    {
        FormBorderStyle = FormBorderStyle.None;
        TopMost = true;
        ShowInTaskbar = false;
        StartPosition = FormStartPosition.Manual;
        BackColor = Color.FromArgb(12, 14, 17);
        Text = "Playlist Mini";
        dataDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "PlaylistMini");
        posFile = Path.Combine(dataDir, "pos.txt");
        wv = new WebView2();
        wv.Dock = DockStyle.Fill;
        wv.DefaultBackgroundColor = Color.FromArgb(12, 14, 17);
        Controls.Add(wv);
        Load += OnFormLoad;
        FormClosing += OnFormClosing;
        ResizeBegin += OnResizeBegin;
        ResizeEnd += OnResizeEnd;
    }

    public void ToggleVisible()
    {
        if (!Visible)
        {
            HideFromAltTab();
            Show();
            BringFront();
        }
        else if (!pinned && Form.ActiveForm != this)
        {
            // not pinned and behind other windows: bring it forward instead of hiding it
            BringFront();
        }
        else
        {
            Hide();
        }
    }

    void BringFront()
    {
        TopMost = true;
        BringToFront();
        Activate();
        TopMost = pinned;
    }

    void PushPin()
    {
        try
        {
            if (wv.CoreWebView2 != null)
                wv.CoreWebView2.ExecuteScriptAsync("window.__setPin&&window.__setPin(" + (pinned ? "true" : "false") + ")");
        }
        catch (Exception) { }
    }

    // Keep the window out of Alt+Tab and Task View: tool-window style on, app-window style off.
    // Applied when the window is created, before every show, and once more after it is shown.
    void HideFromAltTab()
    {
        try
        {
            int ex = GetWindowLong(Handle, -20);          // GWL_EXSTYLE
            ex = (ex | 0x80) & ~0x40000;                  // add WS_EX_TOOLWINDOW, remove WS_EX_APPWINDOW
            SetWindowLong(Handle, -20, ex);
        }
        catch (Exception) { }
    }

    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        HideFromAltTab();
    }

    protected override void OnShown(EventArgs e)
    {
        base.OnShown(e);
        HideFromAltTab();
    }

    // Tool-window style: keeps the window out of Alt+Tab (and Task View).
    protected override CreateParams CreateParams
    {
        get
        {
            CreateParams cp = base.CreateParams;
            cp.ExStyle |= 0x80;      // WS_EX_TOOLWINDOW
            cp.ExStyle &= ~0x40000;  // not WS_EX_APPWINDOW
            return cp;
        }
    }

    // The WebView sits inside a small padding, so the strip around it belongs to this form.
    // Hit-testing that strip lets you drag any edge or corner to resize.
    protected override void WndProc(ref Message m)
    {
        if (m.Msg == 0x84) // WM_NCHITTEST
        {
            base.WndProc(ref m);
            if ((int)m.Result == 1) // HTCLIENT
            {
                long lp = m.LParam.ToInt64();
                int x = (short)(lp & 0xFFFF);
                int y = (short)((lp >> 16) & 0xFFFF);
                Point p = PointToClient(new Point(x, y));
                bool l = p.X < grip;
                bool r = p.X >= ClientSize.Width - grip;
                bool t = p.Y < grip;
                bool b = p.Y >= ClientSize.Height - grip;
                int res = 0;
                if (t && l) res = 13;
                else if (t && r) res = 14;
                else if (b && l) res = 16;
                else if (b && r) res = 17;
                else if (l) res = 10;
                else if (r) res = 11;
                else if (t) res = 12;
                else if (b) res = 15;
                if (res != 0) m.Result = (IntPtr)res;
            }
            return;
        }
        base.WndProc(ref m);
    }

    void LoadState()
    {
        // file format: x,y,width,height,manualSize(0/1),pinned(0/1)
        try
        {
            string[] a = File.ReadAllText(posFile).Trim().Split(',');
            if (a.Length >= 2)
            {
                savedPos = new Point(int.Parse(a[0]), int.Parse(a[1]));
                haveSavedPos = true;
            }
            if (a.Length >= 4)
            {
                int w = int.Parse(a[2]);
                int h = int.Parse(a[3]);
                if (w >= MinW && h >= MinH && w < 4000 && h < 3000)
                {
                    savedSize = new Size(w, h);
                    haveSavedSize = true;
                }
            }
            if (a.Length >= 5) manualSize = (a[4] == "1");
            if (a.Length >= 6) pinned = (a[5] != "0");
        }
        catch (Exception) { }
    }

    void SaveState()
    {
        try
        {
            Directory.CreateDirectory(dataDir);
            int w = (int)Math.Round(ClientSize.Width / scale);
            int h = (int)Math.Round(ClientSize.Height / scale);
            File.WriteAllText(posFile, Location.X + "," + Location.Y + "," + w + "," + h + "," + (manualSize ? "1" : "0") + "," + (pinned ? "1" : "0"));
        }
        catch (Exception) { }
    }

    void Place()
    {
        Point p = savedPos;
        bool ok = false;
        if (haveSavedPos)
        {
            foreach (Screen sc in Screen.AllScreens)
            {
                if (sc.WorkingArea.Contains(p)) ok = true;
            }
        }
        if (!ok)
        {
            Rectangle wa = Screen.PrimaryScreen.WorkingArea;
            p = new Point(wa.Left + 16, wa.Bottom - Height - 16);
        }
        Location = p;
    }

    async void OnFormLoad(object sender, EventArgs e)
    {
        scale = DeviceDpi / 96f;
        grip = (int)Math.Round(GripPx * scale);
        Padding = new Padding(grip);
        MinimumSize = new Size((int)(MinW * scale), (int)(MinH * scale));
        LoadState();
        TopMost = pinned;
        if (haveSavedSize && manualSize)
        {
            sizeLocked = true;
            ClientSize = new Size((int)(savedSize.Width * scale), (int)(savedSize.Height * scale));
        }
        else
        {
            ClientSize = new Size((int)(DefaultW * scale), (int)(DefaultH * scale));
        }
        Place();
        try
        {
            int pref = 2; // rounded corners on Windows 11
            DwmSetWindowAttribute(Handle, 33, ref pref, 4);
        }
        catch (Exception) { }

        try
        {
            string udf = Path.Combine(dataDir, "wv2");
            CoreWebView2Environment env = await CoreWebView2Environment.CreateAsync(null, udf, null);
            await wv.EnsureCoreWebView2Async(env);
        }
        catch (Exception ex)
        {
            MessageBox.Show("Could not start WebView2:\n" + ex.Message, "Playlist Mini");
            Close();
            return;
        }

        CoreWebView2Settings st = wv.CoreWebView2.Settings;
        st.AreDefaultContextMenusEnabled = false;
        st.AreDevToolsEnabled = false;
        st.IsStatusBarEnabled = false;
        st.IsZoomControlEnabled = false;
        st.IsPinchZoomEnabled = false;
        st.IsSwipeNavigationEnabled = false;

        wv.CoreWebView2.WebMessageReceived += OnWebMessage;
        InitSmtc();
        retryTimer.Interval = 5000;
        retryTimer.Tick += delegate (object s5, EventArgs a5)
        {
            retryTimer.Stop();
            try { wv.CoreWebView2.Navigate(Url); }
            catch (Exception) { }
        };
        wv.CoreWebView2.NavigationCompleted += delegate (object s4, CoreWebView2NavigationCompletedEventArgs a4)
        {
            if (a4.IsSuccess)
            {
                retryTimer.Stop();
                PushPin();
            }
            else
            {
                // no network yet (for example right after signing in): try again in 5 seconds
                retryTimer.Stop();
                retryTimer.Start();
            }
        };
        wv.CoreWebView2.NewWindowRequested += delegate (object s2, CoreWebView2NewWindowRequestedEventArgs a2)
        {
            a2.Handled = true;
        };
        wv.CoreWebView2.NavigationStarting += delegate (object s3, CoreWebView2NavigationStartingEventArgs a3)
        {
            try
            {
                if (new Uri(a3.Uri).Host != Host) a3.Cancel = true;
            }
            catch (Exception) { a3.Cancel = true; }
        };
        wv.CoreWebView2.Navigate(Url);
    }

    void OnWebMessage(object sender, CoreWebView2WebMessageReceivedEventArgs e)
    {
        string m = null;
        try { m = e.TryGetWebMessageAsString(); }
        catch (Exception) { return; }
        if (m == null) return;

        if (m == "drag")
        {
            ReleaseCapture();
            SendMessage(Handle, 0xA1, (IntPtr)2, IntPtr.Zero); // WM_NCLBUTTONDOWN, HTCAPTION
        }
        else if (m == "close")
        {
            Close();
        }
        else if (m == "pin")
        {
            pinned = !pinned;
            TopMost = pinned;
            PushPin();
            SaveState();
        }
        else if (m == "whoami")
        {
            // The page matches this name against Spotify Connect to find this PC's device.
            try { wv.CoreWebView2.PostWebMessageAsString("pc:" + Environment.MachineName); }
            catch (Exception) { }
        }
        else if (m == "launch")
        {
            LaunchSpotify();
        }
        else if (m.StartsWith("h:"))
        {
            // Fit the height to the page only until a size is saved or you resize by hand.
            int h;
            if (!sizeLocked && int.TryParse(m.Substring(2), out h) && h > 20 && h < 600)
            {
                int target = (int)Math.Ceiling(h * scale) + 2 * grip + 2;
                ClientSize = new Size(ClientSize.Width, target);
            }
        }
        else if (m.StartsWith("now:"))
        {
            // The page reports the current track; drive the OS now-playing overlay.
            try
            {
                var ser = new DataContractJsonSerializer(typeof(NowInfo));
                byte[] bytes = Encoding.UTF8.GetBytes(m.Substring(4));
                using (var ms = new MemoryStream(bytes))
                {
                    var n = (NowInfo)ser.ReadObject(ms);
                    UpdateSmtc(n);
                }
            }
            catch (Exception) { }
        }
    }

    // Started when nothing is reachable: the phone is asleep and Spotify is closed here.
    // The page then waits for it to appear in Spotify Connect and plays muted.
    void LaunchSpotify()
    {
        try
        {
            string exe = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData),
                "Spotify", "Spotify.exe");
            if (File.Exists(exe))
                Process.Start(new ProcessStartInfo(exe, "--minimized") { UseShellExecute = true });
            else
                Process.Start(new ProcessStartInfo("spotify:", "") { UseShellExecute = true });
        }
        catch (Exception) { }
    }

    // ---------- media transport controls (media keys + now-playing overlay) ----------
    void InitSmtc()
    {
        try
        {
            mediaPlayer = new MediaPlayer();
            // Without this, the player's internal command manager swallows SMTC
            // button presses (it has no media of its own) and ButtonPressed never fires.
            mediaPlayer.CommandManager.IsEnabled = false;
            smtc = mediaPlayer.SystemMediaTransportControls;
            smtc.IsEnabled = true;
            smtc.IsPlayEnabled = true;
            smtc.IsPauseEnabled = true;
            smtc.IsNextEnabled = true;
            smtc.IsPreviousEnabled = true;
            smtc.PlaybackStatus = MediaPlaybackStatus.Stopped;
            smtc.ButtonPressed += OnSmtcButton;
        }
        catch (Exception) { smtc = null; }
    }

    void OnSmtcButton(SystemMediaTransportControls sender, SystemMediaTransportControlsButtonPressedEventArgs e)
    {
        string cmd = null;
        switch (e.Button)
        {
            case SystemMediaTransportControlsButton.Play: cmd = "media:play"; break;
            case SystemMediaTransportControlsButton.Pause: cmd = "media:pause"; break;
            case SystemMediaTransportControlsButton.Next: cmd = "media:next"; break;
            case SystemMediaTransportControlsButton.Previous: cmd = "media:previous"; break;
        }
        if (cmd != null)
        {
            try { wv.CoreWebView2.PostWebMessageAsString(cmd); }
            catch (Exception) { }
        }
    }

    void UpdateSmtc(NowInfo n)
    {
        if (smtc == null) return;
        try
        {
            var updater = smtc.DisplayUpdater;
            updater.Type = MediaPlaybackType.Music;
            updater.MusicProperties.Title = n.title ?? "";
            updater.MusicProperties.Artist = n.artist ?? "";
            updater.MusicProperties.AlbumTitle = n.album ?? "";
            if (!string.IsNullOrEmpty(n.img))
            {
                try { updater.Thumbnail = RandomAccessStreamReference.CreateFromUri(new Uri(n.img)); }
                catch (Exception) { }
            }
            smtc.PlaybackStatus = n.playing ? MediaPlaybackStatus.Playing : MediaPlaybackStatus.Paused;
            updater.Update();
        }
        catch (Exception) { }
    }

    void OnResizeBegin(object sender, EventArgs e)
    {
        sizeAtBegin = ClientSize;
    }

    void OnResizeEnd(object sender, EventArgs e)
    {
        // fires after a move or a resize; only a changed size counts as resizing by hand
        if (ClientSize != sizeAtBegin)
        {
            manualSize = true;
            sizeLocked = true;
        }
        SaveState();
    }

    void OnFormClosing(object sender, FormClosingEventArgs e)
    {
        SaveState();
    }
}
