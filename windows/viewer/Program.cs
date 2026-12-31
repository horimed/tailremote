using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.IO.Compression;
using System.Net;
using System.Net.Sockets;
using System.Reflection;
using System.Management;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;

namespace TailRemoteViewer
{
    internal sealed class ProxyServer : IDisposable
    {
        private static readonly Dictionary<string, string> Mime = CreateMime();
        private readonly string targetHost;
        private readonly string targetOrigin;
        private readonly int preferredPort;
        private readonly Action returnToLogin;
        private string returnToken;
        private readonly Dictionary<string, byte[]> assets = new Dictionary<string, byte[]>(StringComparer.OrdinalIgnoreCase);
        private TcpListener listener;
        private Thread acceptThread;
        private volatile bool running;

        public int Port { get; private set; }
        public string LocalOrigin { get { return "http://127.0.0.1:" + Port; } }

        public ProxyServer(string targetHost, string targetOrigin, int preferredPort, Action returnToLogin = null)
        {
            this.targetHost = targetHost;
            this.targetOrigin = targetOrigin;
            this.preferredPort = preferredPort;
            this.returnToLogin = returnToLogin;
            returnToken = NewReturnToken();
            LoadAssets();
        }

        private static string NewReturnToken()
        {
            byte[] bytes = new byte[32];
            using (RNGCryptoServiceProvider rng = new RNGCryptoServiceProvider()) rng.GetBytes(bytes);
            StringBuilder hex = new StringBuilder(bytes.Length * 2);
            foreach (byte value in bytes) hex.Append(value.ToString("x2"));
            return hex.ToString();
        }

        private static Dictionary<string, string> CreateMime()
        {
            Dictionary<string, string> m = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            m[".html"] = "text/html; charset=utf-8";
            m[".js"] = "text/javascript; charset=utf-8";
            m[".css"] = "text/css; charset=utf-8";
            m[".json"] = "application/json; charset=utf-8";
            m[".webmanifest"] = "application/manifest+json; charset=utf-8";
            m[".svg"] = "image/svg+xml";
            m[".png"] = "image/png";
            m[".ico"] = "image/x-icon";
            m[".txt"] = "text/plain; charset=utf-8";
            return m;
        }

        private void LoadAssets()
        {
            Assembly asm = Assembly.GetExecutingAssembly();
            using (Stream s = asm.GetManifestResourceStream("web.zip"))
            {
                if (s == null) throw new Exception("缺少内嵌的 web.zip");
                using (ZipArchive zip = new ZipArchive(s, ZipArchiveMode.Read))
                {
                    foreach (ZipArchiveEntry entry in zip.Entries)
                    {
                        if (string.IsNullOrEmpty(entry.Name)) continue;
                        using (Stream es = entry.Open())
                        using (MemoryStream ms = new MemoryStream())
                        {
                            es.CopyTo(ms);
                            string name = entry.FullName.Replace('\\', '/').TrimStart('/');
                            assets[name] = ms.ToArray();
                        }
                    }
                }
            }
        }

        public void Start()
        {
            int start = preferredPort > 0 ? preferredPort : 7991;
            Exception last = null;
            for (int i = 0; i < 30; i++)
            {
                int port = start + i;
                if (port > 65535) break;
                TcpListener l = new TcpListener(IPAddress.Loopback, port);
                try
                {
                    l.Start();
                    listener = l;
                    Port = port;
                    break;
                }
                catch (Exception ex)
                {
                    last = ex;
                    try { l.Stop(); } catch { }
                }
            }
            if (listener == null) throw new Exception("无法启动本地 HTTP 服务" + (last != null ? "：" + last.Message : ""));
            running = true;
            acceptThread = new Thread(AcceptLoop);
            acceptThread.IsBackground = true;
            acceptThread.Start();
        }

        private void AcceptLoop()
        {
            while (running)
            {
                TcpClient client;
                try { client = listener.AcceptTcpClient(); }
                catch { if (!running) break; Thread.Sleep(10); continue; }
                ThreadPool.QueueUserWorkItem(delegate(object state) { HandleClient((TcpClient)state); }, client);
            }
        }

        private void HandleClient(TcpClient client)
        {
            using (client)
            {
                try
                {
                    client.NoDelay = true;
                    using (NetworkStream stream = client.GetStream())
                    {
                        stream.ReadTimeout = 30000;
                        stream.WriteTimeout = 300000;
                        HandleConnection(stream);
                    }
                }
                catch (Exception ex)
                {
                    Program.WriteLog("connection error: " + ex.Message);
                }
            }
        }

        private void HandleConnection(NetworkStream stream)
        {
            BufferedReader reader = new BufferedReader(stream);
            string headerBlock = reader.ReadHeaderBlock();
            if (headerBlock == null) return;
            string[] lines = headerBlock.Split(new string[] { "\r\n" }, StringSplitOptions.RemoveEmptyEntries);
            if (lines.Length == 0) return;
            string[] first = lines[0].Split(' ');
            if (first.Length < 2) return;
            string method = first[0].ToUpperInvariant();
            string rawTarget = first[1];
            Dictionary<string, List<string>> headers = new Dictionary<string, List<string>>(StringComparer.OrdinalIgnoreCase);
            for (int i = 1; i < lines.Length; i++)
            {
                int colon = lines[i].IndexOf(':');
                if (colon <= 0) continue;
                string name = lines[i].Substring(0, colon).Trim();
                string value = lines[i].Substring(colon + 1).Trim();
                List<string> list;
                if (!headers.TryGetValue(name, out list)) { list = new List<string>(); headers[name] = list; }
                list.Add(value);
            }
            byte[] body = ReadRequestBody(reader, headers);
            string pathQuery = rawTarget;
            if (rawTarget.StartsWith("http://", StringComparison.OrdinalIgnoreCase) || rawTarget.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
            {
                Uri u;
                if (Uri.TryCreate(rawTarget, UriKind.Absolute, out u)) pathQuery = u.PathAndQuery;
            }
            int q = pathQuery.IndexOf('?');
            string pathOnly = q >= 0 ? pathQuery.Substring(0, q) : pathQuery;
            if (string.Equals(pathOnly, "/__tailremote_viewer/return", StringComparison.OrdinalIgnoreCase))
            {
                if (!IsAuthorizedReturnRequest(method, headers))
                {
                    WriteError(stream, 403, "Forbidden");
                    return;
                }
                returnToken = NewReturnToken();
                ServeEmptyJson(stream);
                Action callback = returnToLogin;
                if (callback != null) callback();
                return;
            }
            string asset;
            if (TryResolveAsset(Uri.UnescapeDataString(pathOnly), out asset))
            {
                ServeAsset(stream, method, asset);
                return;
            }
            Forward(stream, method, pathQuery, headers, body);
        }

        private static string GetHeader(Dictionary<string, List<string>> headers, string name)
        {
            List<string> list;
            if (headers.TryGetValue(name, out list) && list.Count > 0) return string.Join(", ", list.ToArray());
            return null;
        }

        private bool IsAuthorizedReturnRequest(string method, Dictionary<string, List<string>> headers)
        {
            if (!string.Equals(method, "POST", StringComparison.OrdinalIgnoreCase)) return false;
            string origin = GetHeader(headers, "Origin");
            string host = GetHeader(headers, "Host");
            string site = GetHeader(headers, "Sec-Fetch-Site");
            string supplied = GetHeader(headers, "X-TailRemote-Viewer-Token");
            if (!string.Equals(origin, LocalOrigin, StringComparison.OrdinalIgnoreCase)) return false;
            if (!string.Equals(host, "127.0.0.1:" + Port, StringComparison.OrdinalIgnoreCase)) return false;
            if (!string.Equals(site, "same-origin", StringComparison.OrdinalIgnoreCase)) return false;
            if (string.IsNullOrEmpty(supplied) || supplied.Length != returnToken.Length) return false;
            int diff = 0;
            for (int i = 0; i < returnToken.Length; i++) diff |= supplied[i] ^ returnToken[i];
            return diff == 0;
        }

        private static byte[] ReadRequestBody(BufferedReader reader, Dictionary<string, List<string>> headers)
        {
            string te = GetHeader(headers, "Transfer-Encoding");
            if (!string.IsNullOrEmpty(te) && te.IndexOf("chunked", StringComparison.OrdinalIgnoreCase) >= 0)
            {
                using (MemoryStream ms = new MemoryStream())
                {
                    while (true)
                    {
                        string line = reader.ReadLine();
                        if (line == null) break;
                        int semi = line.IndexOf(';');
                        if (semi >= 0) line = line.Substring(0, semi);
                        int size;
                        if (!int.TryParse(line.Trim(), System.Globalization.NumberStyles.HexNumber, System.Globalization.CultureInfo.InvariantCulture, out size)) break;
                        if (size <= 0)
                        {
                            while (true) { string trailer = reader.ReadLine(); if (string.IsNullOrEmpty(trailer)) break; }
                            break;
                        }
                        byte[] chunk = reader.ReadExact(size);
                        if (chunk == null) break;
                        ms.Write(chunk, 0, chunk.Length);
                        reader.ReadLine();
                    }
                    return ms.ToArray();
                }
            }
            string cl = GetHeader(headers, "Content-Length");
            if (!string.IsNullOrEmpty(cl))
            {
                int len;
                if (int.TryParse(cl.Trim(), out len) && len > 0)
                {
                    byte[] data = reader.ReadExact(len);
                    return data ?? new byte[0];
                }
            }
            return new byte[0];
        }

        private bool TryResolveAsset(string path, out string asset)
        {
            asset = null;
            if (path == "/" || path == "/index.html") { asset = "index.html"; return true; }
            if (path.StartsWith("/display/", StringComparison.OrdinalIgnoreCase))
            {
                string rest = path.Substring("/display/".Length).Trim('/');
                if (rest.Length > 0 && rest.IndexOf('/') < 0) { asset = "index.html"; return true; }
            }
            if (path.StartsWith("/api/", StringComparison.OrdinalIgnoreCase) ||
                path.StartsWith("/t/", StringComparison.OrdinalIgnoreCase) ||
                path.StartsWith("/T/", StringComparison.OrdinalIgnoreCase) ||
                path.StartsWith("/files/", StringComparison.OrdinalIgnoreCase))
            {
                return false;
            }
            string rel = path.TrimStart('/');
            if (rel.Length == 0) return false;
            if (rel.IndexOf('\\') >= 0) return false;
            string[] parts = rel.Split('/');
            foreach (string part in parts)
            {
                if (part == "..") return false;
            }
            if (assets.ContainsKey(rel)) { asset = rel; return true; }
            return false;
        }

        private void ServeAsset(NetworkStream stream, string method, string asset)
        {
            byte[] data = assets[asset];
            if (string.Equals(asset, "index.html", StringComparison.OrdinalIgnoreCase))
            {
                string html = Encoding.UTF8.GetString(data);
                string marker = "<script>window.__TAILREMOTE_WINDOWS_VIEWER__=true;window.__TAILREMOTE_VIEWER_RETURN_TOKEN__='"
                    + returnToken + "';</script>";
                int headIndex = html.IndexOf("<head>", StringComparison.OrdinalIgnoreCase);
                if (headIndex >= 0)
                {
                    data = Encoding.UTF8.GetBytes(html.Insert(headIndex + 6, "\n    " + marker));
                }
            }
            int dot = asset.LastIndexOf('.');
            string ext = dot >= 0 ? asset.Substring(dot).ToLowerInvariant() : "";
            string ct;
            if (!Mime.TryGetValue(ext, out ct)) ct = "application/octet-stream";
            StringBuilder sb = new StringBuilder();
            sb.Append("HTTP/1.1 200 OK\r\n");
            sb.Append("Content-Type: ").Append(ct).Append("\r\n");
            sb.Append("Cache-Control: no-store\r\n");
            sb.Append("Content-Length: ").Append(data.Length).Append("\r\n");
            sb.Append("Connection: close\r\n\r\n");
            byte[] head = Encoding.ASCII.GetBytes(sb.ToString());
            stream.Write(head, 0, head.Length);
            if (!string.Equals(method, "HEAD", StringComparison.OrdinalIgnoreCase) && data.Length > 0)
                stream.Write(data, 0, data.Length);
            stream.Flush();
        }

        private static void ServeEmptyJson(NetworkStream stream)
        {
            byte[] body = Encoding.UTF8.GetBytes("{}");
            string head = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nCache-Control: no-store\r\nContent-Length: "
                + body.Length + "\r\nConnection: close\r\n\r\n";
            byte[] headBytes = Encoding.ASCII.GetBytes(head);
            stream.Write(headBytes, 0, headBytes.Length);
            stream.Write(body, 0, body.Length);
            stream.Flush();
        }

        private void Forward(NetworkStream stream, string method, string pathQuery, Dictionary<string, List<string>> headers, byte[] body)
        {
            string url = targetOrigin + pathQuery;
            HttpWebRequest up = (HttpWebRequest)WebRequest.Create(url);
            up.Method = method;
            up.AllowAutoRedirect = false;
            up.Proxy = null;
            up.Timeout = 30000;
            up.ReadWriteTimeout = 300000;
            up.KeepAlive = false;
            up.Host = targetHost;
            up.ServicePoint.Expect100Continue = false;
            string ua = GetHeader(headers, "User-Agent");
            if (!string.IsNullOrEmpty(ua)) up.UserAgent = ua;
            string referer = GetHeader(headers, "Referer");
            if (!string.IsNullOrEmpty(referer))
            {
                Uri ru;
                if (Uri.TryCreate(referer, UriKind.Absolute, out ru)) up.Referer = targetOrigin + ru.PathAndQuery;
                else up.Referer = referer;
            }

            HashSet<string> skip = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            skip.Add("Host");
            skip.Add("Connection");
            skip.Add("Content-Length");
            skip.Add("Transfer-Encoding");
            skip.Add("Accept-Encoding");
            skip.Add("Expect");
            skip.Add("Keep-Alive");
            skip.Add("Proxy-Connection");
            skip.Add("Upgrade");
            skip.Add("User-Agent");
            skip.Add("Referer");
            foreach (KeyValuePair<string, List<string>> pair in headers)
            {
                if (skip.Contains(pair.Key)) continue;
                string val = string.Join(", ", pair.Value.ToArray());
                if (pair.Key.Equals("Origin", StringComparison.OrdinalIgnoreCase)) val = targetOrigin;
                try { up.Headers[pair.Key] = val; } catch { }
            }

            if (body.Length > 0 || method == "POST" || method == "PUT" || method == "PATCH")
            {
                up.ContentLength = body.Length;
                if (body.Length > 0)
                {
                    using (Stream dst = up.GetRequestStream()) dst.Write(body, 0, body.Length);
                }
            }

            HttpWebResponse upstream = null;
            try
            {
                upstream = (HttpWebResponse)up.GetResponse();
            }
            catch (WebException ex)
            {
                upstream = ex.Response as HttpWebResponse;
                if (upstream == null)
                {
                    WriteError(stream, 502, "无法连接受控端 " + targetHost + "：" + ex.Message);
                    return;
                }
            }

            using (upstream)
            {
                int status = (int)upstream.StatusCode;
                List<string[]> respHeaders = new List<string[]>();
                foreach (string key in upstream.Headers.AllKeys)
                {
                    if (key.Equals("Transfer-Encoding", StringComparison.OrdinalIgnoreCase) ||
                        key.Equals("Content-Length", StringComparison.OrdinalIgnoreCase) ||
                        key.Equals("Connection", StringComparison.OrdinalIgnoreCase) ||
                        key.Equals("Keep-Alive", StringComparison.OrdinalIgnoreCase))
                    {
                        continue;
                    }
                    string[] values = upstream.Headers.GetValues(key);
                    if (values == null) continue;
                    foreach (string original in values)
                    {
                        string value = original;
                        if (key.Equals("Location", StringComparison.OrdinalIgnoreCase) &&
                            value.StartsWith(targetOrigin, StringComparison.OrdinalIgnoreCase))
                        {
                            value = LocalOrigin + value.Substring(targetOrigin.Length);
                        }
                        respHeaders.Add(new string[] { key, value });
                    }
                }
                long contentLength = upstream.ContentLength;
                bool noBody = method == "HEAD" || status == 204 || status == 304 || (status >= 100 && status < 200);
                StringBuilder sb = new StringBuilder();
                sb.Append("HTTP/1.1 ").Append(status).Append(' ').Append(upstream.StatusDescription).Append("\r\n");
                foreach (string[] kv in respHeaders)
                {
                    sb.Append(kv[0]).Append(": ").Append(kv[1]).Append("\r\n");
                }
                if (!noBody && contentLength < 0)
                {
                    sb.Append("Transfer-Encoding: chunked\r\n");
                }
                else if (contentLength >= 0)
                {
                    sb.Append("Content-Length: ").Append(contentLength).Append("\r\n");
                }
                else
                {
                    sb.Append("Content-Length: 0\r\n");
                }
                sb.Append("Connection: close\r\n\r\n");
                byte[] head = Encoding.ASCII.GetBytes(sb.ToString());
                stream.Write(head, 0, head.Length);
                if (!noBody)
                {
                    using (Stream us = upstream.GetResponseStream())
                    {
                        if (us != null)
                        {
                            byte[] buffer = new byte[65536];
                            if (contentLength < 0)
                            {
                                while (true)
                                {
                                    int n = us.Read(buffer, 0, buffer.Length);
                                    if (n <= 0) break;
                                    byte[] size = Encoding.ASCII.GetBytes(n.ToString("x") + "\r\n");
                                    stream.Write(size, 0, size.Length);
                                    stream.Write(buffer, 0, n);
                                    byte[] crlf = new byte[] { 13, 10 };
                                    stream.Write(crlf, 0, 2);
                                }
                                byte[] end = Encoding.ASCII.GetBytes("0\r\n\r\n");
                                stream.Write(end, 0, end.Length);
                            }
                            else
                            {
                                while (true)
                                {
                                    int n = us.Read(buffer, 0, buffer.Length);
                                    if (n <= 0) break;
                                    stream.Write(buffer, 0, n);
                                }
                            }
                        }
                    }
                }
                stream.Flush();
            }
        }

        private static void WriteError(NetworkStream stream, int status, string message)
        {
            byte[] msg = Encoding.UTF8.GetBytes("TailRemote Viewer proxy error: " + message);
            string head = "HTTP/1.1 " + status + " Bad Gateway\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: " + msg.Length + "\r\nConnection: close\r\n\r\n";
            byte[] h = Encoding.ASCII.GetBytes(head);
            stream.Write(h, 0, h.Length);
            stream.Write(msg, 0, msg.Length);
            stream.Flush();
        }

        private sealed class BufferedReader
        {
            private readonly Stream stream;
            private readonly byte[] buffer = new byte[16384];
            private int pos;
            private int len;

            public BufferedReader(Stream s) { stream = s; }

            private int ReadByte()
            {
                if (pos >= len)
                {
                    len = stream.Read(buffer, 0, buffer.Length);
                    pos = 0;
                    if (len <= 0) return -1;
                }
                return buffer[pos++];
            }

            public string ReadLine()
            {
                MemoryStream ms = new MemoryStream();
                bool any = false;
                while (true)
                {
                    int b = ReadByte();
                    if (b < 0) break;
                    any = true;
                    if (b == 10) break;
                    if (b != 13) ms.WriteByte((byte)b);
                }
                if (!any) return null;
                return Encoding.ASCII.GetString(ms.ToArray());
            }

            public string ReadHeaderBlock()
            {
                MemoryStream ms = new MemoryStream();
                while (true)
                {
                    int b = ReadByte();
                    if (b < 0) return null;
                    ms.WriteByte((byte)b);
                    if (ms.Length > 65536) throw new Exception("请求头过大");
                    if (ms.Length >= 4)
                    {
                        byte[] data = ms.GetBuffer();
                        int l = (int)ms.Length;
                        if (data[l - 4] == 13 && data[l - 3] == 10 && data[l - 2] == 13 && data[l - 1] == 10)
                        {
                            return Encoding.ASCII.GetString(data, 0, l - 4);
                        }
                    }
                }
            }

            public byte[] ReadExact(int count)
            {
                if (count < 0) return null;
                byte[] data = new byte[count];
                int offset = 0;
                while (offset < count)
                {
                    int n = Read(data, offset, count - offset);
                    if (n <= 0) return null;
                    offset += n;
                }
                return data;
            }

            public int Read(byte[] dest, int offset, int count)
            {
                if (pos >= len)
                {
                    len = stream.Read(buffer, 0, buffer.Length);
                    pos = 0;
                    if (len <= 0) return 0;
                }
                int n = Math.Min(count, len - pos);
                Array.Copy(buffer, pos, dest, offset, n);
                pos += n;
                return n;
            }
        }

        public void Dispose()
        {
            running = false;
            TcpListener l = listener;
            listener = null;
            if (l != null)
            {
                try { l.Stop(); } catch { }
            }
        }
    }

    internal sealed class RoundedPanel : Panel
    {
        public int Radius = 14;
        public Color BorderColor = Color.FromArgb(78, 118, 158);

        public RoundedPanel()
        {
            DoubleBuffered = true;
            SetStyle(ControlStyles.ResizeRedraw | ControlStyles.OptimizedDoubleBuffer, true);
        }

        protected override void OnResize(EventArgs eventargs)
        {
            base.OnResize(eventargs);
            UpdateRegion();
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            UpdateRegion();
        }

        private void UpdateRegion()
        {
            if (Width <= 0 || Height <= 0) return;
            using (GraphicsPath path = CreateRoundPath(new Rectangle(0, 0, Width, Height), Radius))
            {
                Region = new Region(path);
            }
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            base.OnPaint(e);
            if (Width <= 1 || Height <= 1) return;
            e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
            using (GraphicsPath path = CreateRoundPath(new Rectangle(0, 0, Width - 1, Height - 1), Radius))
            using (Pen pen = new Pen(BorderColor, 2.5f))
            {
                e.Graphics.DrawPath(pen, path);
            }
        }

        internal static GraphicsPath CreateRoundPath(Rectangle rect, int radius)
        {
            GraphicsPath path = new GraphicsPath();
            int d = Math.Max(1, radius * 2);
            path.AddArc(rect.Left, rect.Top, d, d, 180, 90);
            path.AddArc(rect.Right - d, rect.Top, d, d, 270, 90);
            path.AddArc(rect.Right - d, rect.Bottom - d, d, d, 0, 90);
            path.AddArc(rect.Left, rect.Bottom - d, d, d, 90, 90);
            path.CloseFigure();
            return path;
        }
    }

    internal sealed class ArrowButton : Button
    {
        public Image Icon;

        public ArrowButton()
        {
            SetStyle(ControlStyles.UserPaint | ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer | ControlStyles.ResizeRedraw, true);
            FlatStyle = FlatStyle.Flat;
            FlatAppearance.BorderSize = 0;
            BackColor = Color.FromArgb(11, 29, 49);
            Text = "";
            Cursor = Cursors.Hand;
            AccessibleName = "登录";
        }

        protected override void OnPaint(PaintEventArgs pevent)
        {
            Graphics g = pevent.Graphics;
            g.Clear(BackColor);
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.InterpolationMode = InterpolationMode.HighQualityBicubic;
            if (Icon != null)
            {
                g.DrawImage(Icon, new Rectangle(0, 0, Width, Height));
                return;
            }
            using (Pen pen = new Pen(Enabled ? Color.White : Color.FromArgb(120, 140, 160), 2f))
            {
                pen.StartCap = LineCap.Round;
                pen.EndCap = LineCap.Round;
                pen.LineJoin = LineJoin.Round;
                float cy = Height / 2f;
                float left = Width * 0.29f;
                float right = Width * 0.70f;
                float head = Width * 0.14f;
                g.DrawLine(pen, left, cy, right, cy);
                g.DrawLine(pen, right - head, cy - head, right, cy);
                g.DrawLine(pen, right - head, cy + head, right, cy);
            }
        }

        protected override void OnEnabledChanged(EventArgs e) { Invalidate(); base.OnEnabledChanged(e); }
    }

    internal sealed class CenteredTextBox : TextBox
    {
        protected override CreateParams CreateParams
        {
            get
            {
                CreateParams cp = base.CreateParams;
                cp.Style |= 0x0001;
                return cp;
            }
        }
    }

    internal sealed class MainForm : Form
    {
        private const int DirectPort = 7444;
        private const string DirectToken = "HORIMED";
        private const string TailRemoteVersion = "v2.5.1";

        private readonly CenteredTextBox hostBox;
        private readonly Label placeholderLabel;
        private readonly Label statusLabel;
        private readonly Label poweredLabel;
        private readonly ArrowButton connectButton;
        private readonly PictureBox quitButton;
        private readonly NotifyIcon tray;
        private readonly string autoHost;
        private readonly bool autoConnect;
        private readonly bool noBrowser;
        private readonly int preferredPort;
        private readonly int browserDebugPort;
        private ProxyServer server;
        private Process browserProcess;
        private string browserProfilePath;
        private string currentUrl = "";
        private RoundedPanel inputPanel;
        private Image logoImage;
        private Rectangle logoRect;
        private volatile int connectGeneration;

        public MainForm(string[] args)
        {
            autoHost = null;
            autoConnect = false;
            noBrowser = false;
            preferredPort = 7991;
            browserDebugPort = 0;
            for (int i = 0; i < args.Length; i++)
            {
                string a = args[i];
                if (a.Equals("--host", StringComparison.OrdinalIgnoreCase) && i + 1 < args.Length) autoHost = args[++i];
                else if (a.Equals("--token", StringComparison.OrdinalIgnoreCase) && i + 1 < args.Length) i++;
                else if (a.Equals("--local-port", StringComparison.OrdinalIgnoreCase) && i + 1 < args.Length)
                {
                    int p;
                    if (int.TryParse(args[++i], out p)) preferredPort = p;
                }
                else if (a.Equals("--browser-debug-port", StringComparison.OrdinalIgnoreCase) && i + 1 < args.Length)
                {
                    int p;
                    if (int.TryParse(args[++i], out p)) browserDebugPort = p;
                }
                else if (a.Equals("--auto", StringComparison.OrdinalIgnoreCase)) autoConnect = true;
                else if (a.Equals("--no-browser", StringComparison.OrdinalIgnoreCase)) noBrowser = true;
            }

            Text = "TailRemote 查看器";
            ClientSize = new Size(1280, 720);
            FormBorderStyle = FormBorderStyle.None;
            StartPosition = FormStartPosition.CenterScreen;
            WindowState = FormWindowState.Maximized;
            MaximizeBox = false;
            MinimizeBox = false;
            KeyPreview = true;
            DoubleBuffered = true;
            BackColor = Color.FromArgb(4, 16, 30);
            Font = new Font("Microsoft YaHei UI", 10F);
            BackgroundImage = LoadLoginBackground();
            BackgroundImageLayout = ImageLayout.Stretch;

            logoImage = LoadEmbeddedImage("logo_large.png");
            Paint += delegate(object s, PaintEventArgs e)
            {
                if (logoImage == null || logoRect.Width <= 0) return;
                e.Graphics.InterpolationMode = InterpolationMode.HighQualityBicubic;
                e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
                e.Graphics.DrawImage(logoImage, logoRect);
            };

            inputPanel = new RoundedPanel();
            inputPanel.BackColor = Color.FromArgb(11, 29, 49);
            inputPanel.BorderColor = Color.FromArgb(70, 108, 146);
            inputPanel.Radius = 10;
            Controls.Add(inputPanel);

            hostBox = new CenteredTextBox();
            hostBox.BorderStyle = BorderStyle.None;
            hostBox.BackColor = Color.FromArgb(11, 29, 49);
            hostBox.ForeColor = Color.FromArgb(232, 242, 255);
            hostBox.Font = new Font("Microsoft YaHei UI", 12.5F);
            hostBox.Text = autoHost != null ? autoHost : (LoadSavedHost() ?? "");
            inputPanel.Controls.Add(hostBox);

            placeholderLabel = new Label();
            placeholderLabel.Text = "输入受控端 IP";
            placeholderLabel.Font = new Font("Microsoft YaHei UI", 12.5F);
            placeholderLabel.ForeColor = Color.FromArgb(200, 224, 247);
            placeholderLabel.BackColor = inputPanel.BackColor;
            placeholderLabel.TextAlign = ContentAlignment.MiddleCenter;
            placeholderLabel.Cursor = Cursors.IBeam;
            placeholderLabel.Click += delegate { hostBox.Focus(); };
            placeholderLabel.MouseDown += delegate { hostBox.Focus(); };
            inputPanel.Controls.Add(placeholderLabel);
            placeholderLabel.BringToFront();
            hostBox.TextChanged += delegate { UpdatePlaceholder(); };
            hostBox.Enter += delegate { UpdatePlaceholder(); };
            hostBox.Leave += delegate { UpdatePlaceholder(); };

            connectButton = new ArrowButton();
            connectButton.BackColor = inputPanel.BackColor;
            connectButton.Icon = LoadEmbeddedImage("enter.png");
            connectButton.Click += delegate { Connect(); };
            inputPanel.Controls.Add(connectButton);
            connectButton.BringToFront();

            statusLabel = new Label();
            statusLabel.ForeColor = Color.FromArgb(200, 220, 240);
            statusLabel.BackColor = Color.Transparent;
            statusLabel.Font = new Font("Microsoft YaHei UI", 9.5F);
            statusLabel.TextAlign = ContentAlignment.MiddleCenter;
            statusLabel.Text = "";
            Controls.Add(statusLabel);

            poweredLabel = new Label();
            poweredLabel.Text = "Powered by TailRemote " + TailRemoteVersion + " · Customized for HORIMED";
            poweredLabel.ForeColor = Color.FromArgb(145, 173, 198);
            poweredLabel.BackColor = Color.Transparent;
            poweredLabel.Font = new Font("Microsoft YaHei UI", 9F);
            poweredLabel.TextAlign = ContentAlignment.MiddleCenter;
            poweredLabel.UseMnemonic = false;
            Controls.Add(poweredLabel);

            quitButton = new PictureBox();
            quitButton.Image = LoadEmbeddedImage("quit.png");
            quitButton.SizeMode = PictureBoxSizeMode.Zoom;
            quitButton.BackColor = Color.Transparent;
            quitButton.Cursor = Cursors.Hand;
            quitButton.Size = new Size(56, 56);
            quitButton.Click += delegate { Close(); };
            Controls.Add(quitButton);

            AcceptButton = connectButton;
            KeyDown += delegate(object s, KeyEventArgs e)
            {
                if (e.KeyCode == Keys.Escape) Close();
            };
            Resize += delegate { LayoutLoginPage(); };
            Shown += delegate { LayoutLoginPage(); connectButton.Focus(); UpdatePlaceholder(); };

            tray = new NotifyIcon();
            tray.Icon = SystemIcons.Application;
            tray.Text = "TailRemote 查看器";
            ContextMenuStrip menu = new ContextMenuStrip();
            menu.Items.Add("显示窗口", null, delegate { ShowFromTray(); });
            menu.Items.Add("重新打开查看器", null, delegate
            {
                if (!string.IsNullOrEmpty(currentUrl) && !noBrowser) LaunchBrowser(currentUrl);
            });
            menu.Items.Add("退出程序", null, delegate { Close(); });
            tray.ContextMenuStrip = menu;
            tray.Visible = true;
            tray.DoubleClick += delegate { ShowFromTray(); };

            FormClosing += OnFormClosing;
            Shown += delegate
            {
                if (autoConnect) BeginInvoke(new MethodInvoker(Connect));
            };
        }

        private static Image LoadLoginBackground()
        {
            return LoadEmbeddedImage("main_blue.png");
        }

        private static Image LoadEmbeddedImage(string name)
        {
            try
            {
                using (Stream s = Assembly.GetExecutingAssembly().GetManifestResourceStream(name))
                {
                    if (s == null) return null;
                    using (Image img = Image.FromStream(s))
                    {
                        return new Bitmap(img);
                    }
                }
            }
            catch
            {
                return null;
            }
        }

        private void LayoutLoginPage()
        {
            int w = ClientSize.Width, h = ClientSize.Height;
            if (w <= 0 || h <= 0) return;
            if (logoImage != null)
            {
                int logoW = Math.Min(920, Math.Max(360, (int)(w * 0.50)));
                int logoH = logoImage.Width > 0 ? Math.Max(36, logoW * logoImage.Height / logoImage.Width) : 90;
                logoRect = new Rectangle((w - logoW) / 2, Math.Max(28, (int)(h * 0.34) - logoH / 2), logoW, logoH);
                Invalidate();
            }
            int inputW = Math.Min(540, Math.Max(340, (int)(w * 0.30)));
            int inputH = 48;
            int inputX = (w - inputW) / 2;
            int inputY = Math.Max(0, (int)(h * 0.73) - inputH / 2);
            if (inputPanel != null)
            {
                inputPanel.Size = new Size(inputW, inputH);
                inputPanel.Location = new Point(inputX, inputY);
                if (hostBox != null)
                {
                    hostBox.Location = new Point(14, (inputH - hostBox.Height) / 2);
                    hostBox.Width = inputW - 28;
                }
                if (placeholderLabel != null)
                {
                    placeholderLabel.Location = new Point(14, (inputH - 24) / 2);
                    placeholderLabel.Size = new Size(inputW - 28, 24);
                }
                if (connectButton != null)
                {
                    connectButton.Size = new Size(32, 32);
                    connectButton.Location = new Point(inputW - 32 - 10, (inputH - 32) / 2);
                }
            }
            if (statusLabel != null)
            {
                statusLabel.Location = new Point(0, inputY + inputH + 12);
                statusLabel.Size = new Size(w, 26);
            }
            if (poweredLabel != null)
            {
                poweredLabel.Location = new Point(0, Math.Max(0, h - 56));
                poweredLabel.Size = new Size(w, 24);
            }
            if (quitButton != null)
                quitButton.Location = new Point((int)(w * 0.88) - quitButton.Width / 2 + 130, (int)(h * 0.077) - quitButton.Height / 2);
        }

        private void UpdatePlaceholder()
        {
            if (placeholderLabel == null || hostBox == null) return;
            placeholderLabel.Visible = hostBox.Text.Length == 0 && !hostBox.Focused;
        }

        private static IEnumerable<string> SavedHostFiles()
        {
            string exeDir = null;
            try { exeDir = Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location); } catch { }
            yield return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "TailRemoteViewer", "last-host.txt");
            if (!string.IsNullOrEmpty(exeDir)) yield return Path.Combine(exeDir, "last-host.txt");
            yield return Path.Combine(Path.GetTempPath(), "TailRemoteViewer", "last-host.txt");
        }

        private static string LoadSavedHost()
        {
            foreach (string path in SavedHostFiles())
            {
                try
                {
                    if (!File.Exists(path)) continue;
                    string value = File.ReadAllText(path, Encoding.UTF8).Trim();
                    if (value.Length > 0) return value;
                }
                catch { }
            }
            return null;
        }

        private static void SaveSavedHost(string host)
        {
            if (string.IsNullOrEmpty(host)) return;
            foreach (string path in SavedHostFiles())
            {
                try
                {
                    Directory.CreateDirectory(Path.GetDirectoryName(path));
                    File.WriteAllText(path, host, new UTF8Encoding(false));
                    return;
                }
                catch { }
            }
        }

        private static bool ParseTarget(string input, out string hostPort, out string origin, out string error)
        {
            hostPort = null;
            origin = null;
            error = null;
            string raw = (input ?? "").Trim();
            if (raw.Length == 0) { error = "请输入受控端地址"; return false; }
            string scheme = "http";
            if (raw.StartsWith("http://", StringComparison.OrdinalIgnoreCase)) raw = raw.Substring(7);
            else if (raw.StartsWith("https://", StringComparison.OrdinalIgnoreCase)) { scheme = "https"; raw = raw.Substring(8); }
            int slash = raw.IndexOfAny(new char[] { '/', '?', '#' });
            if (slash >= 0) raw = raw.Substring(0, slash);
            string host;
            int port = 0;
            if (raw.StartsWith("["))
            {
                int end = raw.IndexOf(']');
                if (end < 0) { error = "地址格式不正确"; return false; }
                host = raw.Substring(0, end + 1);
                if (end + 1 < raw.Length && raw[end + 1] == ':')
                {
                    if (!int.TryParse(raw.Substring(end + 2), out port)) { error = "端口格式不正确"; return false; }
                }
            }
            else
            {
                int colon = raw.LastIndexOf(':');
                if (colon > 0 && raw.IndexOf(':') == colon)
                {
                    host = raw.Substring(0, colon);
                    if (!int.TryParse(raw.Substring(colon + 1), out port)) { error = "端口格式不正确"; return false; }
                }
                else host = raw;
            }
            if (host.Length == 0) { error = "请输入受控端 IP"; return false; }
            port = DirectPort;
            if (port > 65535) { error = "端口超出范围"; return false; }
            hostPort = host + ":" + port;
            origin = scheme + "://" + hostPort;
            return true;
        }

        private static string FindBrowser()
        {
            string[] candidates = new string[]
            {
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), @"Microsoft\Edge\Application\msedge.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), @"Microsoft\Edge\Application\msedge.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), @"Microsoft\Edge\Application\msedge.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), @"Google\Chrome\Application\chrome.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), @"Google\Chrome\Application\chrome.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), @"Google\Chrome\Application\chrome.exe")
            };
            foreach (string p in candidates)
            {
                if (File.Exists(p)) return p;
            }
            return null;
        }

        private static string EnsureWritableDir(string primary, string name)
        {
            string[] candidates = new string[]
            {
                primary,
                Path.Combine(Path.GetTempPath(), "TailRemoteViewer", name),
                Path.Combine(Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location), name)
            };
            foreach (string dir in candidates)
            {
                if (string.IsNullOrEmpty(dir)) continue;
                try
                {
                    Directory.CreateDirectory(dir);
                    string probe = Path.Combine(dir, ".write-test");
                    File.WriteAllText(probe, "ok");
                    File.Delete(probe);
                    return dir;
                }
                catch { }
            }
            return primary;
        }

        private void LaunchBrowser(string url)
        {
            Program.WriteLog("LaunchBrowser: find browser");
            try
            {
                if (browserProcess != null)
                {
                    browserProcess.Refresh();
                    if (!browserProcess.HasExited)
                    {
                        Program.WriteLog("LaunchBrowser: already running, pid=" + browserProcess.Id);
                        return;
                    }
                    browserProcess.Dispose();
                    browserProcess = null;
                }
            }
            catch
            {
                browserProcess = null;
            }
            string exe = FindBrowser();
            if (string.IsNullOrEmpty(exe))
            {
                Program.WriteLog("LaunchBrowser: no Chromium, falling back to default browser");
                Process.Start(new ProcessStartInfo(url) { UseShellExecute = true });
                return;
            }
            string profile = EnsureWritableDir(
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), @"TailRemoteViewer\browser"),
                "browser-profile");
            browserProfilePath = profile;
            Program.WriteLog("LaunchBrowser: exe=" + exe + " profile=" + profile + " url=" + url);
            ProcessStartInfo psi = new ProcessStartInfo();
            psi.FileName = exe;
            psi.UseShellExecute = true;
            psi.Arguments = "--app=\"" + url + "\" --start-fullscreen --user-data-dir=\"" + profile + "\" --no-first-run --no-default-browser-check --disable-sync --disable-background-mode --disable-features=msImplicitSignin,msEdgeFirstRunExperience,msSyncPromo,EdgeSync,FirstRunExperience";
            if (browserDebugPort > 0) psi.Arguments += " --remote-debugging-port=" + browserDebugPort;
            browserProcess = Process.Start(psi);
            Program.WriteLog("LaunchBrowser: started pid=" + (browserProcess != null ? browserProcess.Id.ToString() : "unknown"));
        }

        private void CloseBrowserWindow()
        {
            Process process = browserProcess;
            browserProcess = null;
            string profile = browserProfilePath;
            browserProfilePath = null;
            if (process != null)
            {
                try
                {
                    process.Refresh();
                    if (!process.HasExited)
                    {
                        Program.WriteLog("CloseBrowser: closing pid=" + process.Id);
                        if (!process.CloseMainWindow() || !process.WaitForExit(5000))
                        {
                            if (!process.HasExited)
                            {
                                Program.WriteLog("CloseBrowser: terminating pid=" + process.Id);
                                process.Kill();
                                process.WaitForExit(3000);
                            }
                        }
                    }
                }
                catch (Exception ex)
                {
                    Program.WriteLog("CloseBrowser failed: " + ex.Message);
                }
                finally
                {
                    process.Dispose();
                }
            }
            if (!string.IsNullOrEmpty(profile)) CloseBrowserProfile(profile);
        }

        private static void CloseBrowserProfile(string profile)
        {
            // Edge/Chrome may hand the window to a different process than the
            // launcher returned by Process.Start. Match only our dedicated
            // wrapper profile so normal user browser windows are never touched.
            for (int attempt = 0; attempt < 2; attempt++)
            {
                List<int> pids = new List<int>();
                try
                {
                    using (ManagementObjectSearcher searcher = new ManagementObjectSearcher(
                        "SELECT ProcessId, CommandLine FROM Win32_Process WHERE Name = 'msedge.exe' OR Name = 'chrome.exe'"))
                    using (ManagementObjectCollection rows = searcher.Get())
                    {
                        foreach (ManagementObject row in rows)
                        {
                            try
                            {
                                string commandLine = row["CommandLine"] as string;
                                if (!string.IsNullOrEmpty(commandLine) &&
                                    commandLine.IndexOf(profile, StringComparison.OrdinalIgnoreCase) >= 0)
                                {
                                    pids.Add(Convert.ToInt32(row["ProcessId"]));
                                }
                            }
                            catch { }
                        }
                    }
                }
                catch (Exception ex)
                {
                    Program.WriteLog("CloseBrowser profile query failed: " + ex.Message);
                    return;
                }
                if (pids.Count == 0) return;
                Program.WriteLog("CloseBrowser: terminating " + pids.Count + " process(es) for dedicated profile");
                foreach (int pid in pids)
                {
                    try
                    {
                        using (Process target = Process.GetProcessById(pid))
                        {
                            if (!target.HasExited) target.Kill();
                        }
                    }
                    catch { }
                }
                Thread.Sleep(200);
            }
        }

        private void Connect()
        {
            CloseBrowserWindow();
            if (server != null)
            {
                server.Dispose();
                server = null;
            }
            connectGeneration++;
            string hostPort, origin, error;
            if (!ParseTarget(hostBox.Text, out hostPort, out origin, out error))
            {
                statusLabel.ForeColor = Color.FromArgb(255, 190, 120);
                statusLabel.Text = error;
                return;
            }
            SaveSavedHost(hostBox.Text.Trim());
            string token = DirectToken;
            connectButton.Enabled = false;
            hostBox.Enabled = false;
            statusLabel.ForeColor = Color.FromArgb(200, 220, 240);
            statusLabel.Text = "正在启动本地服务…";
            bool watching = false;
            try
            {
                Program.WriteLog("Connect: target=" + hostPort + " token=" + token);
                ProxyServer s = new ProxyServer(hostPort, origin, preferredPort, delegate
                {
                    PostToUi(delegate { ReturnToLogin(); });
                });
                s.Start();
                server = s;
                Program.WriteLog("Connect: proxy listening at " + s.LocalOrigin);
                string url = s.LocalOrigin + "/t/" + Uri.EscapeDataString(token);
                currentUrl = url;
                if (noBrowser)
                {
                    statusLabel.Text = "本地服务已启动：" + s.LocalOrigin;
                    return;
                }
                bool ignoredAuthRejected;
                HashSet<string> initialIds = QueryConnectedSessionIds(s.LocalOrigin, token, out ignoredAuthRejected);
                statusLabel.Text = "正在打开远程桌面…";
                TopMost = true;
                BringToFront();
                Activate();
                LaunchBrowser(url);
                int generation = connectGeneration;
                watching = true;
                statusLabel.Text = "正在等待远程桌面连接…";
                string hostLabel = hostPort;
                int portColon = hostLabel.LastIndexOf(':');
                if (portColon > 0) hostLabel = hostLabel.Substring(0, portColon);
                StartConnectWatcher(generation, token, s.LocalOrigin, hostLabel, initialIds);
            }
            catch (Exception ex)
            {
                Program.WriteLog("Connect failed: " + ex);
                if (server != null)
                {
                    server.Dispose();
                    server = null;
                }
                TopMost = false;
                connectButton.Enabled = true;
                hostBox.Enabled = true;
                statusLabel.ForeColor = Color.FromArgb(255, 190, 120);
                statusLabel.Text = "连接失败：" + ex.Message;
            }
            finally
            {
                if (!watching)
                {
                    connectButton.Enabled = true;
                    hostBox.Enabled = true;
                }
            }
        }

        private static HashSet<string> QueryConnectedSessionIds(string localOrigin, string token, out bool authRejected)
        {
            HashSet<string> ids = new HashSet<string>();
            authRejected = false;
            try
            {
                HttpWebRequest req = (HttpWebRequest)WebRequest.Create(localOrigin + "/api/status");
                req.Proxy = null;
                req.Timeout = 2500;
                req.ReadWriteTimeout = 2500;
                req.Headers[HttpRequestHeader.Cookie] = "tr_direct=" + token;
                using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                using (StreamReader reader = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
                {
                    string body = reader.ReadToEnd();
                    MatchCollection matches = Regex.Matches(body,
                        "\"id\"\\s*:\\s*\"([^\"]+)\"\\s*,\\s*\"direct\"\\s*:\\s*(?:true|false)\\s*,\\s*\"connectionState\"\\s*:\\s*\"connected\"");
                    foreach (Match match in matches)
                    {
                        if (match.Groups.Count > 1) ids.Add(match.Groups[1].Value);
                    }
                }
            }
            catch (WebException ex)
            {
                using (HttpWebResponse response = ex.Response as HttpWebResponse)
                {
                    if (response != null)
                    {
                        int status = (int)response.StatusCode;
                        authRejected = status == 401 || status == 403 || status == 429;
                    }
                }
            }
            catch { }
            return ids;
        }

        private void StartConnectWatcher(int generation, string token, string localOrigin, string targetLabel, HashSet<string> initialIds)
        {
            Thread watcher = new Thread(delegate()
            {
                DateTime started = DateTime.UtcNow;
                while (generation == connectGeneration)
                {
                    bool authRejected;
                    HashSet<string> connected = QueryConnectedSessionIds(localOrigin, token, out authRejected);
                    if (authRejected)
                    {
                        PostToUi(delegate
                        {
                            if (generation != connectGeneration) return;
                            connectGeneration++;
                            connectButton.Enabled = true;
                            hostBox.Enabled = true;
                            statusLabel.ForeColor = Color.FromArgb(255, 170, 150);
                            statusLabel.Text = "连接码与受控端不一致，请检查 viewer 与受控端的固定连接码";
                            Program.WriteLog("Connect: access code rejected by host");
                        });
                        return;
                    }
                    bool hasNewSession = false;
                    foreach (string id in connected)
                    {
                        if (!initialIds.Contains(id)) { hasNewSession = true; break; }
                    }
                    double elapsed = (DateTime.UtcNow - started).TotalSeconds;
                    if (hasNewSession)
                    {
                        PostToUi(delegate
                        {
                            if (generation != connectGeneration) return;
                            connectGeneration++;
                            connectButton.Enabled = true;
                            hostBox.Enabled = true;
                            statusLabel.ForeColor = Color.FromArgb(140, 235, 180);
                            statusLabel.Text = "连接成功，正在进入远程桌面…";
                            Program.WriteLog("Connect: session established after " + elapsed.ToString("0.0") + "s");
                            TopMost = false;
                            Hide();
                            tray.ShowBalloonTip(1500, "已连接", "程序在后台运行，右击托盘图标可重新打开或退出。", ToolTipIcon.Info);
                        });
                        return;
                    }
                    if (elapsed >= 30)
                    {
                        PostToUi(delegate
                        {
                            if (generation != connectGeneration) return;
                            connectGeneration++;
                            connectButton.Enabled = true;
                            hostBox.Enabled = true;
                            statusLabel.ForeColor = Color.FromArgb(255, 170, 150);
                            statusLabel.Text = "连接失败：30 秒内未建立远程桌面连接，请检查 IP、Direct 服务及网络";
                            Program.WriteLog("Connect: timeout");
                        });
                        return;
                    }
                    string text = "正在连接 " + targetLabel + "… " + ((int)elapsed) + " 秒";
                    PostToUi(delegate
                    {
                        if (generation != connectGeneration) return;
                        statusLabel.ForeColor = Color.FromArgb(200, 220, 240);
                        statusLabel.Text = text;
                    });
                    Thread.Sleep(500);
                }
            });
            watcher.IsBackground = true;
            watcher.Start();
        }

        private void PostToUi(MethodInvoker action)
        {
            if (IsDisposed) return;
            try
            {
                BeginInvoke(new MethodInvoker(delegate
                {
                    if (!IsDisposed) action();
                }));
            }
            catch { }
        }

        private void ShowFromTray()
        {
            WindowState = FormWindowState.Maximized;
            Show();
            Activate();
            LayoutLoginPage();
        }

        private void ReturnToLogin()
        {
            Program.WriteLog("Session ended: restoring viewer login");
            connectGeneration++;
            CloseBrowserWindow();
            connectButton.Enabled = true;
            hostBox.Enabled = true;
            statusLabel.ForeColor = Color.FromArgb(200, 220, 240);
            statusLabel.Text = "";
            TopMost = true;
            ShowFromTray();
            UpdatePlaceholder();
        }

        private void OnFormClosing(object sender, FormClosingEventArgs e)
        {
            connectGeneration++;
            TopMost = false;
            CloseBrowserWindow();
            if (server != null)
            {
                server.Dispose();
                server = null;
            }
            try { tray.Visible = false; tray.Dispose(); } catch { }
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                CloseBrowserWindow();
                if (server != null) { server.Dispose(); server = null; }
                try { tray.Dispose(); } catch { }
            }
            base.Dispose(disposing);
        }
    }

    internal static class Program
    {
        private static readonly object LogLock = new object();

        internal static void WriteLog(string message)
        {
            string line = DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss ") + message + Environment.NewLine;
            string exeDir;
            try { exeDir = Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location); } catch { exeDir = null; }
            string[] paths = new string[]
            {
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "TailRemoteViewer", "startup.log"),
                string.IsNullOrEmpty(exeDir) ? null : Path.Combine(exeDir, "TailRemoteViewer.log"),
                Path.Combine(Path.GetTempPath(), "TailRemoteViewer", "startup.log")
            };
            foreach (string path in paths)
            {
                if (string.IsNullOrEmpty(path)) continue;
                try
                {
                    Directory.CreateDirectory(Path.GetDirectoryName(path));
                    lock (LogLock) { File.AppendAllText(path, line); }
                    return;
                }
                catch { }
            }
        }

        private static int RunSelfTest(string[] args)
        {
            string host = "192.168.1.10:7444";
            string token = "HORIMED";
            int port = 7991;
            bool returnSecurityOnly = false;
            for (int i = 0; i < args.Length; i++)
            {
                if (args[i] == "--host" && i + 1 < args.Length) host = args[++i];
                else if (args[i] == "--token" && i + 1 < args.Length) token = args[++i];
                else if (args[i] == "--local-port" && i + 1 < args.Length) int.TryParse(args[++i], out port);
                else if (args[i] == "--return-security-test") returnSecurityOnly = true;
            }
            try
            {
                Console.WriteLine("RUNTIME=" + Environment.Version + " HTTPLISTENER_SUPPORTED=" + HttpListener.IsSupported + " ASM=" + typeof(HttpListener).Assembly.Location);
                Console.WriteLine("LOCALAPP=" + Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData) + " APPDATA=" + Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData) + " CWD=" + Environment.CurrentDirectory);
                try { File.WriteAllText(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "TailRemoteViewer", "direct-test.txt"), "x"); Console.WriteLine("LOCALAPP_WRITE_OK"); }
                catch (Exception ex) { Console.WriteLine("LOCALAPP_WRITE_FAIL: " + ex.Message); }
                try { File.WriteAllText("D:\\Common\\viewer-write-test.txt", "x"); Console.WriteLine("DCOMMON_WRITE_OK"); }
                catch (Exception ex) { Console.WriteLine("DCOMMON_WRITE_FAIL: " + ex.Message); }
                int returnCallbacks = 0;
                using (ProxyServer s = new ProxyServer(host, "http://" + host, port, delegate
                {
                    Interlocked.Increment(ref returnCallbacks);
                }))
                {
                    s.Start();
                    WriteLog("selftest proxy started on " + s.LocalOrigin);
                    Console.WriteLine("PORT=" + s.Port);
                    string root = HttpGet(s.LocalOrigin + "/");
                    Console.WriteLine("ROOT_LEN=" + root.Length + " HAS_END_REMOTE=" + root.Contains("endRemote"));
                    Match returnTokenMatch = Regex.Match(root,
                        "__TAILREMOTE_VIEWER_RETURN_TOKEN__='([0-9a-f]{64})'");
                    bool tokenInjected = returnTokenMatch.Success;
                    int forgedStatus = PostReturnStatus(s.LocalOrigin + "/__tailremote_viewer/return", null, null, null);
                    string validToken = tokenInjected ? returnTokenMatch.Groups[1].Value : "";
                    int authorizedStatus = PostReturnStatus(s.LocalOrigin + "/__tailremote_viewer/return",
                        validToken, s.LocalOrigin, "same-origin");
                    Thread.Sleep(100);
                    int replayStatus = PostReturnStatus(s.LocalOrigin + "/__tailremote_viewer/return",
                        validToken, s.LocalOrigin, "same-origin");
                    Console.WriteLine("RETURN_SECURITY token=" + tokenInjected + " forged=" + forgedStatus
                        + " authorized=" + authorizedStatus + " replay=" + replayStatus
                        + " callbacks=" + returnCallbacks);
                    if (!tokenInjected || forgedStatus != 403 || authorizedStatus != 200 || replayStatus != 403
                        || returnCallbacks != 1)
                        return 1;
                    if (returnSecurityOnly) return 0;
                    string asset = HttpGet(s.LocalOrigin + "/style.css");
                    Console.WriteLine("CSS_LEN=" + asset.Length + " HAS_SCROLL_LOCK=" + asset.Contains("touch-action: none"));
                    string connect = HttpGetNoRedirect(s.LocalOrigin + "/t/" + token);
                    Console.WriteLine("TOKEN=" + connect);
                    string status = HttpGetWithCookie(s.LocalOrigin + "/api/status", "tr_direct=" + token);
                    Console.WriteLine("STATUS=" + status.Substring(0, Math.Min(80, status.Length)));
                    return 0;
                }
            }
            catch (Exception ex)
            {
                WriteLog("selftest failed: " + ex);
                Console.WriteLine("SELFTEST_FAILED: " + ex);
                return 1;
            }
        }

        private static string HttpGet(string url)
        {
            HttpWebRequest req = (HttpWebRequest)WebRequest.Create(url);
            req.Proxy = null;
            req.Timeout = 10000;
            using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
            using (StreamReader r = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
            {
                return r.ReadToEnd();
            }
        }

        private static int PostReturnStatus(string url, string token, string origin, string site)
        {
            try
            {
                HttpWebRequest req = (HttpWebRequest)WebRequest.Create(url);
                req.Proxy = null;
                req.Method = "POST";
                req.ContentLength = 0;
                req.Timeout = 5000;
                req.ReadWriteTimeout = 5000;
                if (origin != null) req.Headers["Origin"] = origin;
                if (site != null) req.Headers["Sec-Fetch-Site"] = site;
                if (token != null) req.Headers["X-TailRemote-Viewer-Token"] = token;
                using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                {
                    return (int)resp.StatusCode;
                }
            }
            catch (WebException ex)
            {
                HttpWebResponse response = ex.Response as HttpWebResponse;
                return response != null ? (int)response.StatusCode : 0;
            }
        }

        private static string HttpGetNoRedirect(string url)
        {
            HttpWebRequest req = (HttpWebRequest)WebRequest.Create(url);
            req.Proxy = null;
            req.AllowAutoRedirect = false;
            req.Timeout = 10000;
            try
            {
                using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                {
                    return (int)resp.StatusCode + " LOC=" + resp.Headers["Location"] + " COOKIE=" + resp.Headers["Set-Cookie"];
                }
            }
            catch (WebException ex)
            {
                HttpWebResponse resp = ex.Response as HttpWebResponse;
                if (resp == null) throw;
                return (int)resp.StatusCode + " LOC=" + resp.Headers["Location"] + " COOKIE=" + resp.Headers["Set-Cookie"];
            }
        }

        private static string HttpGetWithCookie(string url, string cookie)
        {
            HttpWebRequest req = (HttpWebRequest)WebRequest.Create(url);
            req.Proxy = null;
            req.Timeout = 10000;
            req.Headers[HttpRequestHeader.Cookie] = cookie;
            using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
            using (StreamReader r = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
            {
                return r.ReadToEnd();
            }
        }

        [STAThread]
        private static void Main(string[] args)
        {
            for (int i = 0; i < args.Length; i++)
            {
                if (args[i] == "--selftest") Environment.Exit(RunSelfTest(args));
            }
            try
            {
                WriteLog("starting, args=" + string.Join(" ", args));
                AppDomain.CurrentDomain.UnhandledException += delegate(object sender, UnhandledExceptionEventArgs e)
                {
                    WriteLog("UNHANDLED: " + e.ExceptionObject);
                };
                Application.SetUnhandledExceptionMode(UnhandledExceptionMode.CatchException);
                Application.ThreadException += delegate(object sender, ThreadExceptionEventArgs e)
                {
                    WriteLog("UI EXCEPTION: " + e.Exception);
                    MessageBox.Show("启动失败：" + e.Exception.Message, "TailRemote 查看器", MessageBoxButtons.OK, MessageBoxIcon.Error);
                };
                ServicePointManager.DefaultConnectionLimit = 32;
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                Application.Run(new MainForm(args));
                WriteLog("exited normally");
            }
            catch (Exception ex)
            {
                WriteLog("FATAL: " + ex);
                Environment.ExitCode = 1;
            }
        }
    }
}
