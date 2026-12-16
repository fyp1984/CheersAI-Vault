import { useRef, useCallback, useState, useEffect } from 'react';
import { getGiteaStatus, updateGiteaConfig, createGiteaRepo, testGiteaConnection } from '../../services/gitea';
import type { GiteaStatusResponse } from '../../types/gitea';
import { tauriCommands } from '@/lib/tauri';
import { VaultConfigSelector } from '../VaultConfigSelector';
import type { VaultFileBayConfig } from '@/lib/vault';
import { Button, Input, Message, Switch, Badge, Card } from '../ui/cheersai-ui';
import { Database, FileJson, Lightbulb, CheckCircle } from 'lucide-react';

const safeError = (error: unknown, fallback: string) =>
  typeof error === 'string' && /^FILEBAY_[A-Z_]+$/.test(error) ? error : fallback;

export default function GiteaSettingsDesktop() {
  const [status, setStatus] = useState<GiteaStatusResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [creating, setCreating] = useState(false);
  const [testing, setTesting] = useState(false);
  const [autoLoading, setAutoLoading] = useState(false);
  const [autoSyncing, setAutoSyncing] = useState(false);
  const [message, setMessage] = useState<{ type: 'success' | 'error' | 'info'; text: string } | null>(null);
  const [showVaultSelector, setShowVaultSelector] = useState(false);

  const [config, setConfig] = useState({
    url: 'https://uat-filebay.cheersai.cloud',
    token: '',
    owner: '',
    repo: '',
    enabled: false,
  });

  const mounted = useRef(false);
  const latestRequest = useRef(0);
  const importTimer = useRef<number | undefined>(undefined);
  const syncTimer = useRef<number | undefined>(undefined);

  const readStatus = useCallback(() => {
    const request = ++latestRequest.current;
    return getGiteaStatus().then((result) => {
      if (!mounted.current || request !== latestRequest.current) return;
      setStatus(result);

      // 更新配置
      setConfig(prev => ({
        url: result.config.url || prev.url,
        token: '',
        owner: result.config.owner || prev.owner,
        repo: result.config.repo || prev.repo,
        enabled: result.config.enabled || prev.enabled,
      }));
    }).catch(() => {
      if (!mounted.current || request !== latestRequest.current) return;
      console.error('Failed to load Gitea status');
      // 设置默认状态，避免一直加载
      setStatus({
        enabled: false,
        configured: false,
        repo_exists: null,
        config: {
          url: 'https://uat-filebay.cheersai.cloud',
          owner: '',
          repo: '',
          enabled: false,
          has_token: false,
        }
      });
    }).finally(() => {
      if (mounted.current && request === latestRequest.current) setLoading(false);
    });
  }, []);

  useEffect(() => {
    mounted.current = true;
    void readStatus();
    return () => {
      mounted.current = false;
      window.clearTimeout(importTimer.current);
      window.clearTimeout(syncTimer.current);
    };
  }, [readStatus]);

  const loadStatus = () => {
    if (!mounted.current) return;
    setLoading(true);
    return readStatus();
  };

  const handleSave = async () => {
    const tokenProvided = !!config.token;
    const tokenAlreadySaved = !!status?.config.has_token;
    if (!config.url || (!tokenProvided && !tokenAlreadySaved) || !config.owner || !config.repo) {
      setMessage({ type: 'error', text: '请先把必填配置补充完整。' });
      return;
    }

    try {
      setSaving(true);
      await updateGiteaConfig({
        url: config.url,
        ...(tokenProvided ? { token: config.token } : {}),
        owner: config.owner,
        repo: config.repo,
        enabled: config.enabled,
      });
      if (!mounted.current) return;

      const result = await getGiteaStatus();
      if (!mounted.current) return;
      setStatus(result);
      setConfig(prev => ({ ...prev, token: '', enabled: result.config.enabled }));
      setMessage({ type: 'success', text: '配置已保存。' });
    } catch (error) {
      if (!mounted.current) return;
      console.error('Failed to save config');
      setMessage({ type: 'error', text: safeError(error, '保存没有成功，请稍后再试。') });
    } finally {
      if (mounted.current) setSaving(false);
    }
  };

  const handleToggleEnabled = async () => {
    const newEnabled = !config.enabled;
    setConfig({ ...config, enabled: newEnabled });
    try {
      await updateGiteaConfig({ enabled: newEnabled });
      if (!mounted.current) return;
      const result = await getGiteaStatus();
      if (!mounted.current) return;
      setStatus(result);
    } catch {
      if (!mounted.current) return;
      console.error('Failed to toggle enabled');
      setConfig({ ...config, enabled: !newEnabled });
    }
  };

  const handleTestConnection = async () => {
    try {
      setTesting(true);
      const result = await testGiteaConnection();
      if (!mounted.current) return;
      setMessage({ type: 'success', text: '连接成功：' + result });
    } catch (error) {
      if (!mounted.current) return;
      console.error('Connection test failed');
      setMessage({ type: 'error', text: safeError(error, '连接没有成功，请稍后再试。') });
    } finally {
      if (mounted.current) setTesting(false);
    }
  };

  const handleCreateRepo = async () => {
    try {
      setCreating(true);
      const result = await createGiteaRepo(true);
      if (!mounted.current) return;

      // 显示结果
      setMessage({ type: 'success', text: result });

      // 刷新状态
      await loadStatus();
    } catch (error) {
      if (!mounted.current) return;
      console.error('Failed to create repo');
      setMessage({ type: 'error', text: safeError(error, '创建仓库没有成功，请稍后再试。') });
      await loadStatus();
    } finally {
      if (mounted.current) setCreating(false);
    }
  };

  // 一键读取配置文件
  const handleAutoLoadConfig = async () => {
    try {
      setAutoLoading(true);
      setMessage(null);
      const configStatus = await tauriCommands.readFilebayConfig();
      if (!mounted.current) return;

      if (!configStatus.exists || !configStatus.config) {
        setMessage({
          type: 'error',
          text: '还没有找到配置文件。请先在在线工作区下载配置文件到 Downloads 文件夹，再回来点击这里自动读取。'
        });
        return;
      }

      const { config: fileConfig } = configStatus;

      // 自动填充表单
      setConfig({
        url: fileConfig.url || 'https://uat-filebay.cheersai.cloud',
        token: '',
        owner: fileConfig.username || '',
        repo: fileConfig.repoName || '',
        enabled: config.enabled, // 保持当前启用状态
      });

      setMessage({
        type: 'success',
        text: `配置已自动读取：服务器 ${fileConfig.url}，用户 ${fileConfig.username}，仓库 ${fileConfig.repoName}。确认无误后，点击“保存配置”即可生效。`
      });
    } catch (error) {
      if (!mounted.current) return;
      console.error('Failed to auto-load config');
      setMessage({
        type: 'error',
        text: safeError(error, '读取配置没有成功，请稍后再试。')
      });
    } finally {
      if (mounted.current) setAutoLoading(false);
    }
  };

  // 导入配置文件
  const handleImportConfig = async () => {
    try {
      setMessage(null);

      // 使用 Tauri 文件选择器
      const { open } = await import('@tauri-apps/plugin-dialog');
      if (!mounted.current) return;
      const selected = await open({
        multiple: false,
        filters: [{
          name: 'JSON',
          extensions: ['json']
        }],
        title: '选择 FileBay 配置文件',
      });
      if (!mounted.current) return;

      if (!selected) {
        return; // 用户取消选择
      }

      const filePath = selected as string;

      // 导入配置文件
      const result = await tauriCommands.importFilebayConfig(filePath);
      if (!mounted.current) return;

      setMessage({
        type: 'success',
        text: result
      });

      // 导入成功后自动读取配置
      window.clearTimeout(importTimer.current);
      importTimer.current = window.setTimeout(() => {
        void handleAutoLoadConfig();
      }, 500);

    } catch (error) {
      if (!mounted.current) return;
      console.error('Failed to import config');
      setMessage({
        type: 'error',
        text: safeError(error, '导入没有成功，请稍后再试。')
      });
    }
  };

  // 从 Vault 加载配置
  const handleVaultConfigSelected = (vaultConfig: VaultFileBayConfig) => {
    setConfig({
      url: vaultConfig.url,
      token: '',
      owner: vaultConfig.username,
      repo: vaultConfig.repo_name,
      enabled: config.enabled,
    });

    setMessage({
      type: 'success',
      text: `已从 Vault 载入配置：${vaultConfig.email} - ${vaultConfig.repo_name}。确认无误后，点击“保存配置”即可生效。`
    });

    setShowVaultSelector(false);
  };

  // 自动从 Desktop 提取配置
  const handleAutoSync = async () => {
    try {
      setAutoSyncing(true);
      setMessage(null);

      // 调用 Tauri 命令从 Desktop webview 提取配置
      const result = await tauriCommands.extractConfigFromDesktopWebview();
      if (!mounted.current) return;

      setMessage({
        type: 'success',
        text: result
      });

      // 等待一会儿让配置同步完成
      window.clearTimeout(syncTimer.current);
      syncTimer.current = window.setTimeout(() => {
        void loadStatus();
      }, 1000);

    } catch (error) {
      if (!mounted.current) return;
      console.error('Failed to auto-sync');
      setMessage({
        type: 'error',
        text: safeError(error, '自动同步没有成功，请稍后再试。')
      });
    } finally {
      if (mounted.current) setAutoSyncing(false);
    }
  };

  if (loading) {
    return (
      <div className="p-6">
        <div className="animate-pulse space-y-4">
          <div className="h-8 bg-gray-200 rounded-lg w-1/4"></div>
          <div className="h-4 bg-gray-100 rounded w-1/2"></div>
          <div className="space-y-3 mt-6">
            <div className="h-12 bg-gray-200 rounded-lg"></div>
            <div className="h-12 bg-gray-200 rounded-lg"></div>
            <div className="h-12 bg-gray-200 rounded-lg"></div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="p-6 w-full max-w-6xl mx-auto">
      <div className="mb-8">
        <h2 className="text-3xl font-bold text-gray-900 mb-2">FileBay 配置</h2>
        <p className="text-base text-gray-600">
          配置 FileBay 服务器信息，将脱敏后的文件自动上传到 FileBay 仓库进行版本管理
        </p>
      </div>

      {/* 状态指示器 */}
      {status && (
        <Card className="mb-6 p-5">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-4">
              <div className={`w-3 h-3 rounded-full ${
                status.enabled && status.configured && status.repo_exists
                  ? 'bg-success animate-pulse'
                  : status.enabled && status.configured
                  ? 'bg-warning'
                  : 'bg-gray-300'
              }`}></div>
              <div>
                <div className="font-semibold text-gray-900 text-base">
                  {status.enabled && status.configured && status.repo_exists
                    ? '已启用并就绪'
                    : status.enabled && status.configured
                    ? '已配置，需要创建仓库'
                    : status.enabled
                    ? '已启用，需要配置'
                    : '未启用'}
                </div>
                <div className="text-sm text-gray-600 mt-1">
                  {status.configured ? '配置完整' : '请完成配置'}
                  {status.repo_exists !== null && (
                    <> · {status.repo_exists ? '仓库已存在' : '仓库未创建'}</>
                  )}
                </div>
              </div>
            </div>
            <div className="flex gap-2">
              {status.enabled && status.configured && status.repo_exists && (
                <Badge variant="success">就绪</Badge>
              )}
              {status.enabled && status.configured && !status.repo_exists && (
                <Badge variant="warning">待创建</Badge>
              )}
              {!status.configured && (
                <Badge variant="neutral">未配置</Badge>
              )}
            </div>
          </div>
        </Card>
      )}

      {/* 消息提示 */}
      {message && (
        <Message
          type={message.type}
          onClose={() => setMessage(null)}
          className="mb-6"
        >
          {message.text}
        </Message>
      )}

      {/* 配置表单 */}
      <Card className="p-6 mb-6">
        <div className="space-y-6">
          {/* 启用开关 */}
          <Switch
            checked={config.enabled}
            onChange={handleToggleEnabled}
            label="启用 FileBay 上传"
            description="脱敏完成后可选择上传到 FileBay"
          />

          {/* Gitea URL */}
          <Input
            label="FileBay 服务器地址"
            value="https://uat-filebay.cheersai.cloud"
            disabled
          />

          {/* Access Token */}
          <div>
            <div className="relative">
              <Input
                label="访问令牌 (Access Token)"
                type="password"
                value={config.token}
                onChange={(e) => setConfig({ ...config, token: e.target.value })}
                placeholder={status?.config.has_token ? "••••••••（已保存，如需修改请重新输入）" : "输入您的 FileBay Access Token"}
                helperText="在 FileBay 设置 → 应用 → 管理访问令牌 中生成。出于安全考虑，已保存的 Token 不会显示。"
              />
            </div>
            {status?.config.has_token && !config.token && (
              <div className="mt-2 flex items-center gap-2">
                <Badge variant="success">✓ 凭据已安全保存</Badge>
                <span className="text-sm text-gray-600">
                  （出于安全考虑不显示，如需修改请重新输入）
                </span>
              </div>
            )}
          </div>

          {/* Owner */}
          <Input
            label="用户名 / 组织名"
            value={config.owner}
            onChange={(e) => setConfig({ ...config, owner: e.target.value })}
            placeholder="your-username"
          />

          {/* Repo */}
          <Input
            label="仓库名称"
            value={config.repo}
            onChange={(e) => setConfig({ ...config, repo: e.target.value })}
            placeholder="masked-files"
            helperText="用于存储脱敏文件的仓库名称"
          />
        </div>
      </Card>

      {/* 操作按钮 */}
      <div className="flex items-center gap-3 flex-wrap mb-6">
        <Button
          variant="primary"
          icon={FileJson}
          onClick={handleImportConfig}
        >
          手动导入配置
        </Button>

        <Button
          variant="primary"
          icon={Database}
          onClick={handleSave}
          loading={saving}
        >
          保存配置
        </Button>
      </div>

      {/* Vault 配置选择器 */}
      {showVaultSelector && (
        <Card className="mt-6 p-6 bg-info/5 border-2 border-info/20">
          <VaultConfigSelector onConfigSelected={handleVaultConfigSelected} />
        </Card>
      )}

      {/* 故障排查提示 */}
      <div className="mt-8 mb-6 flex items-start gap-3 p-4 bg-warning/10 border border-warning/30 rounded-lg">
        <Lightbulb className="w-5 h-5 text-warning flex-shrink-0 mt-0.5" />
        <div className="flex-1">
          <p className="text-sm text-warning">
            💡 如果下载没有成功同步配置，请重新点击下载 FileBay 配置文件或者手动导入重试。
          </p>
        </div>
      </div>

      {/* 帮助信息 */}
      <div className="mt-8">
        <div className="flex items-start gap-3 p-4 bg-success/5 border border-success/20 rounded-lg">
          <CheckCircle className="w-5 h-5 text-success flex-shrink-0 mt-0.5" />
          <div className="flex-1">
            <h3 className="font-semibold text-success mb-2">快速配置</h3>
            <ol className="space-y-2 text-sm text-gray-700 list-decimal list-inside">
              <li>点击左侧&quot;CheersAI&quot;按钮，进入 Desktop 在线工作区</li>
              <li>在 Desktop 页面访问 FileBay 设置页面</li>
              <li>点击&quot;下载配置文件&quot;按钮</li>
              <li>配置会自动同步到本程序，无需手动操作</li>
            </ol>
          </div>
        </div>
      </div>
    </div>
  );
}
