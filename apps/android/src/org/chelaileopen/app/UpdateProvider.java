package org.chelaileopen.app;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.os.Build;
import android.os.ParcelFileDescriptor;
import android.provider.OpenableColumns;

import org.chelaileopen.app.core.Api;
import org.chelaileopen.app.core.Models;

import java.io.File;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.util.Arrays;

/** 仅向获得临时读权限的安装器提供已校验的更新包。 */
public final class UpdateProvider extends ContentProvider {
    private static final Uri URI = Uri.parse("content://org.chelaileopen.app.update/update.apk");
    private static final String MIME = "application/vnd.android.package-archive";

    private static final int SIGNATURE_FLAGS = Build.VERSION.SDK_INT >= 28
            ? PackageManager.GET_SIGNING_CERTIFICATES : PackageManager.GET_SIGNATURES;

    private static Signature[] signers(PackageInfo info) {
        if (Build.VERSION.SDK_INT < 28) return info.signatures;
        return info.signingInfo == null ? null : info.signingInfo.getApkContentsSigners();
    }

    private static File apk(Context context) {
        return new File(context.getCacheDir(), "update.apk");
    }

    public static long versionCode(PackageInfo info) {
        return Build.VERSION.SDK_INT >= 28 ? info.getLongVersionCode() : info.versionCode;
    }

    public static PackageInfo installed(Context context) {
        try {
            return context.getPackageManager().getPackageInfo(context.getPackageName(), SIGNATURE_FLAGS);
        } catch (PackageManager.NameNotFoundException impossible) {
            throw new IllegalStateException(impossible);
        }
    }

    public static void prepare(Context context, Models.Release release) throws Exception {
        File tmp = File.createTempFile("download-", ".apk", context.getCacheDir());
        try {
            Api.downloadUpdate(release, tmp);
            PackageInfo current = installed(context);
            PackageInfo next = context.getPackageManager().getPackageArchiveInfo(
                    tmp.getAbsolutePath(), SIGNATURE_FLAGS);
            if (next == null || !current.packageName.equals(next.packageName)
                    || !release.version.equals(next.versionName) || versionCode(next) <= versionCode(current)) {
                throw new IOException("安装包包名或版本不匹配");
            }
            Signature[] signatures = signers(next);
            if (signatures == null || signatures.length == 0 || !Arrays.equals(signers(current), signatures)) {
                throw new IOException("安装包签名与当前应用不一致");
            }
            if (!tmp.renameTo(apk(context))) throw new IOException("保存安装包失败");
        } finally {
            tmp.delete();
        }
    }

    public static Intent installIntent(Context context) throws IOException {
        if (!apk(context).isFile()) throw new IOException("安装包已清理，请重新下载");
        return new Intent(Intent.ACTION_VIEW).setDataAndType(URI, MIME)
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
    }

    @Override public boolean onCreate() { return true; }
    @Override public String getType(Uri uri) { return URI.equals(uri) ? MIME : null; }

    @Override
    public ParcelFileDescriptor openFile(Uri uri, String mode) throws FileNotFoundException {
        if (!URI.equals(uri) || !"r".equals(mode)) throw new FileNotFoundException();
        return ParcelFileDescriptor.open(apk(getContext()), ParcelFileDescriptor.MODE_READ_ONLY);
    }

    @Override
    public Cursor query(Uri uri, String[] projection, String selection, String[] args, String order) {
        if (!URI.equals(uri)) return null;
        File file = apk(getContext());
        String[] columns = projection == null
                ? new String[]{OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE} : projection;
        MatrixCursor cursor = new MatrixCursor(columns);
        MatrixCursor.RowBuilder row = cursor.newRow();
        for (String column : columns) {
            if (OpenableColumns.DISPLAY_NAME.equals(column)) row.add(file.getName());
            else if (OpenableColumns.SIZE.equals(column)) row.add(file.length());
            else row.add(null);
        }
        return cursor;
    }

    @Override public Uri insert(Uri uri, ContentValues values) { throw new UnsupportedOperationException(); }
    @Override public int delete(Uri uri, String where, String[] args) { throw new UnsupportedOperationException(); }
    @Override public int update(Uri uri, ContentValues values, String where, String[] args) {
        throw new UnsupportedOperationException();
    }
}
