using System;
using System.Diagnostics;
using System.IO;
using System.Text;

internal static class Program
{
    private static string QuoteArg(string arg)
    {
        if (string.IsNullOrEmpty(arg))
        {
            return "\"\"";
        }
        bool needsQuotes = false;
        for (int i = 0; i < arg.Length; i++)
        {
            char c = arg[i];
            if (c == ' ' || c == '\t' || c == '"')
            {
                needsQuotes = true;
                break;
            }
        }
        if (!needsQuotes)
        {
            return arg;
        }
        StringBuilder sb = new StringBuilder();
        sb.Append('"');
        int backslashes = 0;
        for (int i = 0; i < arg.Length; i++)
        {
            char c = arg[i];
            if (c == '\\')
            {
                backslashes++;
            }
            else if (c == '"')
            {
                sb.Append('\\', backslashes * 2 + 1);
                sb.Append('"');
                backslashes = 0;
            }
            else
            {
                if (backslashes > 0)
                {
                    sb.Append('\\', backslashes);
                    backslashes = 0;
                }
                sb.Append(c);
            }
        }
        if (backslashes > 0)
        {
            sb.Append('\\', backslashes * 2);
        }
        sb.Append('"');
        return sb.ToString();
    }

    private static string JoinArgs(string[] args)
    {
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < args.Length; i++)
        {
            if (i > 0)
            {
                sb.Append(' ');
            }
            sb.Append(QuoteArg(args[i]));
        }
        return sb.ToString();
    }

    [STAThread]
    private static int Main(string[] args)
    {
        string ideDir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\', '/');
        string standaloneExe = Path.Combine(ideDir, "VSCode-win32-x64", "Apotheosys.exe");
        string devDir = Path.Combine(ideDir, "vscode");
        string devExe = Path.Combine(devDir, ".build", "electron", "Apotheosys.exe");

        ProcessStartInfo psi = new ProcessStartInfo();
        psi.UseShellExecute = false;
        psi.CreateNoWindow = true;

        if (psi.EnvironmentVariables.ContainsKey("ELECTRON_RUN_AS_NODE"))
        {
            psi.EnvironmentVariables.Remove("ELECTRON_RUN_AS_NODE");
        }

        if (File.Exists(standaloneExe))
        {
            psi.FileName = standaloneExe;
            psi.WorkingDirectory = Path.GetDirectoryName(standaloneExe);
            psi.Arguments = JoinArgs(args);
        }
        else if (File.Exists(devExe))
        {
            psi.FileName = devExe;
            psi.WorkingDirectory = devDir;
            psi.EnvironmentVariables["NODE_ENV"] = "development";
            psi.EnvironmentVariables["VSCODE_DEV"] = "1";
            psi.EnvironmentVariables["VSCODE_CLI"] = "1";

            string[] fullArgs = new string[args.Length + 2];
            fullArgs[0] = devDir;
            fullArgs[1] = "--disable-extension=vscode.vscode-api-tests";
            for (int i = 0; i < args.Length; i++)
            {
                fullArgs[i + 2] = args[i];
            }
            psi.Arguments = JoinArgs(fullArgs);
        }
        else
        {
            return 1;
        }

        Process.Start(psi);
        return 0;
    }
}
