#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <sddl.h>
#include <userenv.h>

#include <cstdio>
#include <cwchar>
#include <string>
#include <vector>

namespace {
int failed(const wchar_t* action, DWORD error = GetLastError()) {
    std::fwprintf(stderr, L"%ls failed with Windows error %lu\n", action, error);
    return 1;
}

bool accessFile(const std::wstring& name, DWORD access, DWORD disposition, DWORD expectedError = ERROR_SUCCESS) {
    const HANDLE handle = CreateFileW(name.c_str(), access, FILE_SHARE_READ, nullptr, disposition, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (handle == INVALID_HANDLE_VALUE) {
        const DWORD error = GetLastError();
        if (error == expectedError) return true;
        failed(name.c_str(), error);
        return false;
    }
    CloseHandle(handle);
    if (expectedError == ERROR_SUCCESS) return true;
    std::fwprintf(stderr, L"Unexpected access to %ls\n", name.c_str());
    return false;
}

int waitForChild(PROCESS_INFORMATION child) {
    CloseHandle(child.hThread);
    if (WaitForSingleObject(child.hProcess, 10000) != WAIT_OBJECT_0) {
        TerminateProcess(child.hProcess, 1);
        CloseHandle(child.hProcess);
        return failed(L"Wait for sandbox probe", ERROR_TIMEOUT);
    }
    DWORD code = 1;
    GetExitCodeProcess(child.hProcess, &code);
    CloseHandle(child.hProcess);
    return static_cast<int>(code);
}

std::wstring quote(const std::wstring& value) { return L"\"" + value + L"\""; }

int checkAccess(const std::wstring& staged, const std::wstring& outside, bool child) {
    HANDLE token = nullptr;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) return failed(L"OpenProcessToken");
    DWORD isolated = 0;
    DWORD bytes = 0;
    const bool checked = GetTokenInformation(token, TokenIsAppContainer, &isolated, sizeof isolated, &bytes);
    CloseHandle(token);
    if (!checked || !isolated) return failed(L"Check AppContainer token", ERROR_ACCESS_DENIED);

    if (!accessFile(staged + L"\\allowed.txt", GENERIC_READ, OPEN_EXISTING)) return 10;
    if (!accessFile(staged + (child ? L"\\child.txt" : L"\\parent.txt"), GENERIC_WRITE, CREATE_NEW)) return 11;
    if (!accessFile(outside + L"\\protected.txt", GENERIC_READ, OPEN_EXISTING, ERROR_ACCESS_DENIED)) return 12;
    if (!accessFile(outside + L"\\protected.txt", GENERIC_WRITE, OPEN_EXISTING, ERROR_ACCESS_DENIED)) return 13;
    if (!accessFile(outside + L"\\unexpected.txt", GENERIC_WRITE, CREATE_NEW, ERROR_ACCESS_DENIED)) return 14;
    if (GetEnvironmentVariableW(L"STUDIO_PROBE_SECRET", nullptr, 0) != 0) return 15;
    if (child) return 0;

    const std::wstring executable = staged + L"\\probe.exe";
    std::wstring command = quote(executable) + L" --child " + quote(staged) + L" " + quote(outside);
    STARTUPINFOW startup{};
    startup.cb = sizeof startup;
    PROCESS_INFORMATION process{};
    if (!CreateProcessW(executable.c_str(), command.data(), nullptr, nullptr, FALSE, CREATE_NO_WINDOW,
        nullptr, staged.c_str(), &startup, &process)) return failed(L"Start AppContainer child");
    return waitForChild(process);
}
}

int wmain(int argc, wchar_t** argv) {
    if (argc == 4 && std::wstring(argv[1]) == L"--inside") return checkAccess(argv[2], argv[3], false);
    if (argc == 4 && std::wstring(argv[1]) == L"--child") return checkAccess(argv[2], argv[3], true);

    wchar_t probeName[128]{};
    const DWORD nameLength = GetEnvironmentVariableW(L"STUDIO_PROBE_PROFILE", probeName, 128);
    if (nameLength == 0 || nameLength >= 128) return failed(L"Read the unique probe profile name");
    PSID sid = nullptr;
    const HRESULT result = DeriveAppContainerSidFromAppContainerName(probeName, &sid);
    if (FAILED(result)) return failed(L"DeriveAppContainerSidFromAppContainerName", result);
    if (argc == 3 && std::wstring(argv[1]) == L"--make-staged") {
        LPWSTR sidText = nullptr;
        if (!ConvertSidToStringSidW(sid, &sidText)) return failed(L"ConvertSidToStringSidW");
        std::wstring sddl = L"D:(A;OICI;GA;;;OW)(A;OICI;GA;;;";
        sddl += sidText;
        sddl += L")S:(ML;OICI;NW;;;LW)";
        LocalFree(sidText);
        FreeSid(sid);

        PSECURITY_DESCRIPTOR descriptor = nullptr;
        if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl.c_str(), SDDL_REVISION_1, &descriptor, nullptr))
            return failed(L"Parse the staged directory security descriptor");
        SECURITY_ATTRIBUTES access{ sizeof access, descriptor, FALSE };
        const BOOL created = CreateDirectoryW(argv[2], &access);
        const DWORD error = GetLastError();
        LocalFree(descriptor);
        return created ? 0 : failed(L"Create the staged low-integrity directory", error);
    }
    if (argc == 2 && std::wstring(argv[1]) == L"--sid") {
        LPWSTR text = nullptr;
        if (!ConvertSidToStringSidW(sid, &text)) return failed(L"ConvertSidToStringSidW");
        std::wprintf(L"%ls\n", text);
        LocalFree(text);
        FreeSid(sid);
        return 0;
    }
    if (argc != 3) return 2;

    const std::wstring staged = argv[1];
    const std::wstring executable = staged + L"\\probe.exe";
    std::wstring command = quote(executable) + L" --inside " + quote(staged) + L" " + quote(argv[2]);
    SECURITY_CAPABILITIES capabilities{ sid, nullptr, 0, 0 };
    SIZE_T size = 0;
    InitializeProcThreadAttributeList(nullptr, 1, 0, &size);
    std::vector<char> buffer(size);
    auto attributes = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(buffer.data());
    if (!InitializeProcThreadAttributeList(attributes, 1, 0, &size)) return failed(L"Initialize process attributes");
    if (!UpdateProcThreadAttribute(attributes, 0, PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES,
        &capabilities, sizeof capabilities, nullptr, nullptr)) return failed(L"Set AppContainer security capabilities");

    STARTUPINFOEXW startup{};
    startup.StartupInfo.cb = sizeof startup;
    startup.lpAttributeList = attributes;
    PROCESS_INFORMATION process{};
    wchar_t windowsDirectory[MAX_PATH]{};
    if (!GetWindowsDirectoryW(windowsDirectory, MAX_PATH)) return failed(L"GetWindowsDirectoryW");
    wchar_t localAppData[32768]{};
    const DWORD localLength = GetEnvironmentVariableW(L"LOCALAPPDATA", localAppData, 32768);
    if (localLength == 0 || localLength >= 32768) return failed(L"Read LOCALAPPDATA for AppContainer startup");
    std::wstring cleanEnvironment;
    const auto include = [&cleanEnvironment](const wchar_t* name, const std::wstring& value) {
        cleanEnvironment += name;
        cleanEnvironment += L"=";
        cleanEnvironment += value;
        cleanEnvironment.push_back(L'\0');
    };
    include(L"LOCALAPPDATA", localAppData);
    include(L"SystemRoot", windowsDirectory);
    include(L"TEMP", staged);
    include(L"TMP", staged);
    const bool registerProfile = GetEnvironmentVariableW(L"STUDIO_PROBE_REGISTER", nullptr, 0) != 0;
    if (registerProfile) {
        PSID registered = nullptr;
        const HRESULT created = CreateAppContainerProfile(probeName, probeName, L"Temporary OpenCode Studio test",
            nullptr, 0, &registered);
        if (FAILED(created)) return failed(L"Create temporary AppContainer profile", created);
        FreeSid(registered);
    }
    const BOOL started = CreateProcessW(executable.c_str(), command.data(), nullptr, nullptr, FALSE,
        EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW,
        cleanEnvironment.data(), staged.c_str(), &startup.StartupInfo, &process);
    const DWORD launchError = GetLastError();
    DeleteProcThreadAttributeList(attributes);
    FreeSid(sid);
    const int exitCode = started ? waitForChild(process) : failed(L"Start AppContainer", launchError);
    if (registerProfile) {
        const HRESULT deleted = DeleteAppContainerProfile(probeName);
        if (FAILED(deleted)) return failed(L"Delete temporary AppContainer profile", deleted);
    }
    if (exitCode == 0) std::puts("AppContainer parent and child passed in-scope read/write and out-of-scope access checks.");
    else std::fprintf(stderr, "AppContainer probe exit code: %d\n", exitCode);
    return exitCode;
}
