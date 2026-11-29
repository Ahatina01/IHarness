#define NOMINMAX
#include <windows.h>
#include <sddl.h>
#include <userenv.h>

#include <algorithm>
#include <array>
#include <cstdio>
#include <cwctype>
#include <filesystem>
#include <stdexcept>
#include <string>
#include <vector>

namespace {
namespace fs = std::filesystem;

struct Handle {
    HANDLE value;
    explicit Handle(HANDLE handle = nullptr) : value(handle) {}
    Handle(const Handle&) = delete;
    Handle& operator=(const Handle&) = delete;
    ~Handle() { close(); }
    void close() {
        if (value && value != INVALID_HANDLE_VALUE) CloseHandle(value);
        value = nullptr;
    }
};

void check(bool success, const char* operation) {
    if (!success) throw std::runtime_error(std::string(operation) + " (" + std::to_string(GetLastError()) + ")");
}

std::wstring profileName(const fs::path& scratch) {
    const auto name = scratch.filename().wstring();
    if (name.size() != 36 || name.substr(0, 4) != L"run-" ||
        name.find_first_not_of(L"0123456789abcdef", 4) != std::wstring::npos)
        throw std::runtime_error("Invalid Studio sandbox directory.");
    return L"OpenCodeStudio.Shell." + name.substr(4);
}

struct Profile {
    std::wstring name;
    PSID sid = nullptr;
    explicit Profile(const fs::path& scratch) : name(profileName(scratch)) {
        const auto result = CreateAppContainerProfile(name.c_str(), L"OpenCode Studio command",
            L"Temporary command without network capabilities", nullptr, 0, &sid);
        if (FAILED(result)) throw std::runtime_error("CreateAppContainerProfile (" + std::to_string(result) + ")");
    }
    ~Profile() {
        FreeSid(sid);
        DeleteAppContainerProfile(name.c_str());
    }
};

void makeWorkspace(const fs::path& workspace, PSID sid) {
    LPWSTR text = nullptr;
    check(ConvertSidToStringSidW(sid, &text), "ConvertSidToStringSidW");
    const auto access = std::wstring(L"D:P(A;OICI;GA;;;OW)(A;OICI;GA;;;") + text + L")S:(ML;OICI;NW;;;LW)";
    LocalFree(text);
    PSECURITY_DESCRIPTOR descriptor = nullptr;
    check(ConvertStringSecurityDescriptorToSecurityDescriptorW(access.c_str(), SDDL_REVISION_1, &descriptor, nullptr),
        "Create sandbox permissions");
    SECURITY_ATTRIBUTES security{sizeof security, descriptor, FALSE};
    const auto created = CreateDirectoryW(workspace.c_str(), &security);
    const auto error = GetLastError();
    LocalFree(descriptor);
    SetLastError(error);
    check(created, "Create sandbox workspace");
}

bool excluded(std::wstring name) {
    for (auto& c : name) c = static_cast<wchar_t>(std::towlower(c));
    return name == L".git" || name == L".ssh" || name == L".aws" || name == L".codex" ||
        name == L"opencodestudiodata" || name == L"node_modules" || name.starts_with(L".env") ||
        name == L".npmrc" || name.ends_with(L".pem") || name.ends_with(L".key") || name.ends_with(L".pfx");
}

void copyWorkspace(const fs::path& source, const fs::path& workspace, const fs::path& scratch) {
    constexpr unsigned maxFiles = 20'000;
    constexpr unsigned long long maxBytes = 256ULL * 1024 * 1024;
    unsigned count = 0;
    unsigned long long copied = 0;
    std::array<char, 65536> buffer{};
    for (auto entry = fs::recursive_directory_iterator(source); entry != fs::recursive_directory_iterator(); ++entry) {
        const auto input = entry->path();
        const auto name = input.filename().wstring();
        const auto flags = GetFileAttributesW(input.c_str());
        check(flags != INVALID_FILE_ATTRIBUTES, "Get source attributes");
        if (excluded(name) || flags & FILE_ATTRIBUTE_REPARSE_POINT || input == scratch.parent_path()) {
            entry.disable_recursion_pending();
            continue;
        }
        if (++count > maxFiles) throw std::runtime_error("Project snapshot exceeds 20,000 entries.");
        const auto destination = workspace / input.lexically_relative(source);
        if (flags & FILE_ATTRIBUTE_DIRECTORY) {
            fs::create_directory(destination);
            continue;
        }
        Handle read(CreateFileW(input.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING,
            FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_SEQUENTIAL_SCAN, nullptr));
        check(read.value != INVALID_HANDLE_VALUE, "Open a project file for staging");
        BY_HANDLE_FILE_INFORMATION info{};
        check(GetFileInformationByHandle(read.value, &info), "Check staged source file");
        if (info.nNumberOfLinks != 1 || info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) continue;
        Handle write(CreateFileW(destination.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, nullptr));
        check(write.value != INVALID_HANDLE_VALUE, "Open staged file");
        for (;;) {
            DWORD size = 0;
            check(ReadFile(read.value, buffer.data(), static_cast<DWORD>(buffer.size()), &size, nullptr), "Read staged source");
            if (!size) break;
            copied += size;
            if (copied > maxBytes) throw std::runtime_error("Project snapshot exceeds 256 MiB.");
            DWORD written = 0;
            check(WriteFile(write.value, buffer.data(), size, &written, nullptr) && written == size, "Write staged file");
        }
    }
}

struct Attributes {
    std::vector<char> storage;
    LPPROC_THREAD_ATTRIBUTE_LIST data;
    Attributes() {
        SIZE_T size = 0;
        InitializeProcThreadAttributeList(nullptr, 2, 0, &size);
        storage.resize(size);
        data = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(storage.data());
        check(InitializeProcThreadAttributeList(data, 2, 0, &size), "Initialize process attributes");
    }
    ~Attributes() { DeleteProcThreadAttributeList(data); }
};

std::wstring childEnvironment(const fs::path& workspace, const std::wstring& windows, const std::wstring& system) {
    std::array<wchar_t, 32768> local{};
    const auto size = GetEnvironmentVariableW(L"LOCALAPPDATA", local.data(), static_cast<DWORD>(local.size()));
    check(size != 0 && size < local.size(), "Read LOCALAPPDATA for AppContainer");
    std::wstring result;
    auto include = [&](const wchar_t* key, const std::wstring& value) {
        result.append(key).append(L"=").append(value).push_back(L'\0');
    };
    include(L"COMSPEC", system + L"\\cmd.exe");
    include(L"LOCALAPPDATA", local.data());
    include(L"PATH", system);
    include(L"SystemRoot", windows);
    include(L"TEMP", workspace.wstring());
    include(L"TMP", workspace.wstring());
    return result;
}

int run(const fs::path& workspace, const fs::path& cwd, const std::wstring& command, DWORD timeout, PSID sid) {
    wchar_t windows[MAX_PATH]{}, system[MAX_PATH]{};
    check(GetWindowsDirectoryW(windows, MAX_PATH) < MAX_PATH && windows[0], "Find Windows directory");
    check(GetSystemDirectoryW(system, MAX_PATH) < MAX_PATH && system[0], "Find Windows system directory");
    auto environment = childEnvironment(workspace, windows, system);
    const auto executable = std::wstring(system) + L"\\cmd.exe";
    auto line = L"\"" + executable + L"\" /d /s /c \"" + command + L"\"";

    // The child inherits only the output pipe and a closed input pipe.
    SECURITY_ATTRIBUTES inherit{sizeof inherit, nullptr, TRUE};
    Handle output, relay, input, inputWriter;
    check(CreatePipe(&output.value, &relay.value, &inherit, 0), "Create output pipe");
    check(CreatePipe(&input.value, &inputWriter.value, &inherit, 0), "Create input pipe");
    inputWriter.close();
    std::array<HANDLE, 2> shared{relay.value, input.value};
    SECURITY_CAPABILITIES capabilities{sid, nullptr, 0, 0};
    Attributes attributes;
    check(UpdateProcThreadAttribute(attributes.data, 0, PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES,
        &capabilities, sizeof capabilities, nullptr, nullptr), "Apply AppContainer capabilities");
    check(UpdateProcThreadAttribute(attributes.data, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
        shared.data(), sizeof shared, nullptr, nullptr), "Constrain child handle inheritance");

    Handle job(CreateJobObjectW(nullptr, nullptr));
    check(job.value != nullptr, "Create Windows job");
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE |
        JOB_OBJECT_LIMIT_ACTIVE_PROCESS | JOB_OBJECT_LIMIT_JOB_MEMORY;
    limits.BasicLimitInformation.ActiveProcessLimit = 16;
    limits.JobMemoryLimit = 512ULL * 1024 * 1024;
    check(SetInformationJobObject(job.value, JobObjectExtendedLimitInformation, &limits, sizeof limits),
        "Apply Windows job limits");

    STARTUPINFOEXW startup{};
    startup.StartupInfo.cb = sizeof startup;
    startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    startup.StartupInfo.hStdInput = input.value;
    startup.StartupInfo.hStdOutput = relay.value;
    startup.StartupInfo.hStdError = relay.value;
    startup.lpAttributeList = attributes.data;
    PROCESS_INFORMATION process{};
    check(CreateProcessW(executable.c_str(), line.data(), nullptr, nullptr, TRUE, EXTENDED_STARTUPINFO_PRESENT |
        CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW, environment.data(), cwd.c_str(),
        &startup.StartupInfo, &process), "Start Windows AppContainer command");
    Handle worker(process.hProcess), resume(process.hThread);
    if (!AssignProcessToJobObject(job.value, worker.value)) {
        const auto error = GetLastError();
        TerminateProcess(worker.value, 1);
        SetLastError(error);
        check(false, "Assign suspended command to Windows job");
    }
    relay.close();
    input.close();
    check(ResumeThread(resume.value) != static_cast<DWORD>(-1), "Resume isolated command");
    const auto expires = GetTickCount64() + timeout;
    std::array<char, 8192> bytes{};
    unsigned total = 0;
    for (;;) {
        if (GetTickCount64() >= expires) {
            std::fputs("Studio sandbox command timed out.\n", stderr);
            return 124;
        }
        DWORD available = 0;
        if (!PeekNamedPipe(output.value, nullptr, 0, nullptr, &available, nullptr)) {
            check(GetLastError() == ERROR_BROKEN_PIPE, "Check command output");
        }
        if (available) {
            DWORD received = 0;
            check(ReadFile(output.value, bytes.data(), std::min(available, static_cast<DWORD>(bytes.size())), &received, nullptr),
                "Read command output");
            if ((total += received) > 256 * 1024) {
                std::fputs("Studio sandbox output exceeded 256 KiB.\n", stderr);
                return 125;
            }
            std::fwrite(bytes.data(), 1, received, stdout);
            continue;
        }
        const auto result = WaitForSingleObject(worker.value, 20);
        if (result == WAIT_OBJECT_0) {
            DWORD remaining = 0;
            if (PeekNamedPipe(output.value, nullptr, 0, nullptr, &remaining, nullptr) && remaining) continue;
            DWORD exitCode = 0;
            check(GetExitCodeProcess(worker.value, &exitCode), "Get isolated command result");
            return static_cast<int>(exitCode);
        }
        check(result == WAIT_TIMEOUT, "Await isolated command");
    }
}
}

int wmain(int argc, wchar_t** argv) {
    try {
        if (argc == 3 && std::wstring(argv[1]) == L"--cleanup") {
            const auto result = DeleteAppContainerProfile(profileName(argv[2]).c_str());
            return SUCCEEDED(result) || result == HRESULT_FROM_WIN32(ERROR_NOT_FOUND) ? 0 : 125;
        }
        if (argc != 6) throw std::runtime_error("Expected scratch directory, origin, relative working directory, timeout and command.");
        const fs::path scratch = argv[1], source = fs::canonical(argv[2]), relative = argv[3];
        if (!scratch.is_absolute() || !fs::is_directory(scratch) || !source.is_absolute() ||
            relative.is_absolute() || relative.has_root_name())
            throw std::runtime_error("Invalid sandbox paths.");
        for (const auto& item : relative)
            if (item == L"..") throw std::runtime_error("Working directory must stay inside the project.");
        wchar_t* end = nullptr;
        const auto timeout = std::wcstoul(argv[4], &end, 10);
        if (end == argv[4] || *end || !timeout || timeout > 600'000) throw std::runtime_error("Invalid command timeout.");
        const fs::path workspace = scratch / L"workspace";
        Profile profile(scratch);
        makeWorkspace(workspace, profile.sid);
        copyWorkspace(source, workspace, scratch);
        const auto cwd = workspace / relative;
        if (!fs::is_directory(cwd)) throw std::runtime_error("Working directory is missing from the isolated snapshot.");
        return run(workspace, cwd, argv[5], timeout, profile.sid);
    } catch (const std::exception& error) {
        std::fprintf(stderr, "Studio sandbox could not run: %s\n", error.what());
        return 125;
    }
}
