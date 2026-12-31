package com.tailremote.viewer;

import android.content.Context;
import android.util.Log;

import java.io.File;
import java.io.FileWriter;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;

/** Small diagnostics log mirroring the Windows viewer's startup.log. */
final class ViewerLog {
    private static final String TAG = "TailRemoteViewer";
    private static final long MAX_LOG_BYTES = 1024L * 1024L;

    private ViewerLog() {}

    static synchronized void write(Context context, String message) {
        Log.i(TAG, message);
        if (context == null) return;
        try {
            File dir = new File(context.getFilesDir(), "TailRemoteViewer");
            if (!dir.exists() && !dir.mkdirs()) return;
            File file = new File(dir, "startup.log");
            if (file.length() > MAX_LOG_BYTES) {
                // Keep the log bounded; no need to retain ancient startup lines.
                if (!file.delete()) {
                    // Fall through and append if deletion is refused.
                }
            }
            String line = new SimpleDateFormat("yyyy-MM-dd HH:mm:ss", Locale.US)
                    .format(new Date()) + " " + message + "\n";
            try (FileWriter writer = new FileWriter(file, true)) {
                writer.write(line);
            }
        } catch (Exception ignored) {
            // Logging must never break the viewer lifecycle.
        }
    }
}
