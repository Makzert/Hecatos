package brainservice

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
)

type directoryIdentity struct {
	Version   int    `json:"version"`
	ClusterID string `json:"clusterId"`
	ReplicaID string `json:"replicaId"`
}

func prepareClusterConfig(cfg *Config) error {
	if cfg.StartupMode != "" && cfg.StartupMode != "bootstrap" && cfg.StartupMode != "join" && cfg.StartupMode != "resume" {
		return errors.New("startupMode must be bootstrap, join or resume")
	}
	if cfg.StartupMode == "" && cfg.Bootstrap {
		cfg.StartupMode = "bootstrap"
	}
	if cfg.StartupMode == "bootstrap" && len(cfg.Peers) > 5 {
		return errors.New("genesis supports at most five voters")
	}
	ids, addresses := map[string]bool{}, map[string]bool{}
	for _, p := range cfg.Peers {
		if p.ID == "" || p.RaftAddress == "" || p.HTTPURL == "" || ids[p.ID] || addresses[p.RaftAddress] {
			return errors.New("invalid/duplicate peer identity or address")
		}
		ids[p.ID] = true
		addresses[p.RaftAddress] = true
		if cfg.StartupMode == "bootstrap" && p.ID == cfg.ReplicaID && p.RaftAddress != cfg.RaftAddress {
			return errors.New("local peer address mismatch")
		}
	}
	if cfg.StartupMode == "bootstrap" && (len(cfg.Peers) == 0 || !ids[cfg.ReplicaID]) {
		return errors.New("bootstrap requires explicit genesis voters including local member")
	}
	if cfg.StartupMode == "bootstrap" && len(cfg.Peers) == 1 && !cfg.AllowSingleNode {
		return errors.New("single-node bootstrap requires AllowSingleNode=true")
	}
	return nil
}
func ensureDirectoryIdentity(cfg Config) error {
	identity := directoryIdentity{2, cfg.ClusterID, cfg.ReplicaID}
	path := filepath.Join(cfg.DataDir, "cluster.json")
	if b, err := os.ReadFile(path); err == nil {
		var old directoryIdentity
		if json.Unmarshal(b, &old) != nil || old.ClusterID != cfg.ClusterID || old.ReplicaID != cfg.ReplicaID {
			return errors.New("data directory belongs to a different cluster/replica")
		}
		if old.Version > 2 {
			return errors.New("unsupported directory identity version")
		}
		if old.Version == 2 {
			return nil
		}
	} else if !os.IsNotExist(err) {
		return err
	}
	b, _ := json.Marshal(identity)
	fd, err := os.CreateTemp(cfg.DataDir, ".cluster-identity-")
	if err != nil {
		return err
	}
	name := fd.Name()
	defer os.Remove(name)
	if err = fd.Chmod(0600); err == nil {
		_, err = fd.Write(b)
	}
	if err == nil {
		err = fd.Sync()
	}
	closeErr := fd.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	if err = os.Rename(name, path); err != nil {
		return err
	}
	dir, err := os.Open(cfg.DataDir)
	if err != nil {
		return err
	}
	defer dir.Close()
	return dir.Sync()
}
func checkStartupState(cfg *Config, existing bool) error {
	if cfg.StartupMode == "resume" && !existing {
		return errors.New("resume requires existing durable Raft state")
	}
	if cfg.StartupMode == "join" && existing {
		return errors.New("join requires an empty data directory; use resume for existing durable Raft state")
	}
	if cfg.StartupMode == "bootstrap" && existing {
		return nil
	}
	if cfg.StartupMode == "" && !existing && !cfg.Bootstrap {
		return errors.New("empty data directory requires explicit startupMode (bootstrap or join)")
	}
	if cfg.StartupMode == "" && existing {
		cfg.StartupMode = "resume"
	}
	return nil
}
