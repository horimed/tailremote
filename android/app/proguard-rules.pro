# Keep the JavaScript bridge methods exposed to the WebView.
-keepclassmembers class com.tailremote.viewer.MainActivity$AndroidBridge {
    public *;
}
