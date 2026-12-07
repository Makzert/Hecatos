package main

import (
	"fmt"
	"io"
	"os"
	"os/exec"
	"sync"
)

type managedCommandState struct {
	childEnds  []*os.File
	parentEnds []*os.File
}

var managedCommands sync.Map // *exec.Cmd -> *managedCommandState

func commandState(cmd *exec.Cmd) *managedCommandState {
	s, _ := managedCommands.LoadOrStore(cmd, &managedCommandState{})
	return s.(*managedCommandState)
}

// Pipe preparation can fail before Start is reached. It still owns real file
// descriptors and a map entry, so callers that prepare pipes defer this cleanup.
func abandonManagedCommandPreparation(cmd *exec.Cmd) {
	value, ok := managedCommands.Load(cmd)
	if !ok || cmd.Process != nil {
		return
	}
	s := value.(*managedCommandState)
	for _, ends := range [][]*os.File{s.childEnds, s.parentEnds} {
		for _, f := range ends {
			_ = f.Close()
		}
	}
	managedCommands.Delete(cmd)
}

func commandStdinPipe(cmd *exec.Cmd) (io.WriteCloser, error) {
	if cmd.Stdin != nil {
		return nil, fmt.Errorf("stdin already set")
	}
	r, w, err := os.Pipe()
	if err != nil {
		return nil, err
	}
	cmd.Stdin = r
	s := commandState(cmd)
	s.childEnds = append(s.childEnds, r)
	s.parentEnds = append(s.parentEnds, w)
	return w, nil
}

func startManagedCommand(cmd *exec.Cmd) error {
	s := commandState(cmd)
	err := cmd.Start()
	for _, f := range s.childEnds {
		_ = f.Close()
	}
	s.childEnds = nil
	if err != nil {
		for _, f := range s.parentEnds {
			_ = f.Close()
		}
		managedCommands.Delete(cmd)
		return err
	}
	return nil
}

func waitManagedCommand(cmd *exec.Cmd) error {
	managedCommands.Delete(cmd)
	return cmd.Wait()
}
