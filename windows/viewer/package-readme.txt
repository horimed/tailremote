TailRemote 查看器（Windows）
============================

版本：@VERSION@

这是什么
- Windows 远程查看/控制程序，绿色免安装。
- 内嵌修改过的 TailRemote 网页查看器（自动全屏、极简连接与结束界面、可手动结束/重连）。
- 通过本机临时反向代理连接被控端，界面用系统 Microsoft Edge（或 Chrome）以 app 模式打开。

运行要求
- Windows 10/11 x64。
- 已安装 Microsoft Edge 或 Google Chrome。
- 被控端电脑已运行 TailRemote 主机，并启用 Direct 直连（固定端口 7444）。
- 访问端与被控端在同一局域网，且被控端防火墙放行 TailRemote TCP/UDP 7444。

使用方法
1. 把整个 TailRemoteViewer-win-x64 文件夹复制到要测试的访问端电脑。
2. 双击 TailRemoteViewer.exe，会打开全屏登录界面（背景和 HORIMED 标志已内嵌）。
3. 在输入框里输入被控端 IP（例如 192.168.1.10）。程序会自动记住上次输入的 IP，下次打开自动填回。端口固定为 7444、连接码固定为 HORIMED，不需要输入。
4. 按回车或点击输入框右侧的箭头按钮后，登录页会保留在画面上并显示连接进度；连接成功后自动隐藏登录页并进入远程画面，连接失败或超时会在输入框下方显示原因。
5. 页面左上角有“结束”按钮：会尝试关闭浏览器窗口；如果浏览器不允许关闭，会显示“已结束远程会话”，此时直接关闭浏览器窗口即可。
6. 登录界面右上角电源图标、Esc 或 Alt+F4 会关闭登录界面，同时关闭它启动的 Edge/Chrome 网页窗口和本地服务。连接成功后登录界面会自动隐藏，查看器继续在托盘运行；需要完全退出时可使用托盘右键菜单中的“退出程序”。

命令行（可选）
TailRemoteViewer.exe --host 192.168.1.10 --auto
  --local-port 18115     指定本机临时代理端口（默认从 7991 起自动找空闲端口）
  --browser-debug-port 9222   调试用，普通使用不需要
  --token 参数仅为兼容保留，会被忽略（固定为 HORIMED）

常见问题
- 双击后没有反应或页面空白：确认已安装 Edge/Chrome；日志在 %LOCALAPPDATA%\TailRemoteViewer 下。
- 浏览器打不开或一直连接：确认被控端 TailRemote 正在运行、Direct 已启用、固定端口 7444 和固定连接码 HORIMED 与程序一致，IP 正确。
- 注意：不要在带“低完整性级别 (Low Mandatory Level)”的目录里直接运行本程序，否则 Edge 页面会被系统限制；请复制到普通目录后再运行。

固定连接信息
- 端口：7444（固定）
- 连接码：HORIMED（固定）
- 被控端 IP：运行时在登录页输入

许可
- 内嵌的网页查看器修改自 TailRemote；TailRemote 采用 AGPL-3.0 许可，详见同目录 LICENSE 与 THIRD_PARTY_LICENSES.md。
- 本程序仅供本地测试；如需对外分发，请遵守 AGPL-3.0 或联系原作者获取商业授权。
